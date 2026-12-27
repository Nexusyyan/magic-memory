/**
 * Incremental line-based JSONL transcript parser for Claude Code session logs.
 *
 * Performance & correctness invariants:
 * - Tracks incremental progress strictly by 0-based JSONL `lineIndex`.
 * - Maintains an in-process LRU byte-offset index keyed by file path + inode +
 *   nanosecond mtime + size + 16-byte pre-boundary signature so unchanged files resolve
 *   via a single `statSync` and appended files read only newly appended tail bytes.
 * - Guards against incomplete trailing torn-write lines without advancing `nextLineIndex`.
 * - Parses `type === 'user'` and `type === 'assistant'` records while skipping `isMeta`,
 *   `isSidechain`, `isCompactSummary`, `isApiErrorMessage`, synthetic models, and
 *   `tool_result`-only user records when extracting genuine user prompts.
 * - Strips synthetic Magic Memory envelopes (`<magic-memory-baseline>`,
 *   `<memory-recall-hint>`, `<memory-updates>`) and Claude `<system-reminder>` wrappers,
 *   and redacts secrets before returning prompts, responses, tool summaries, or highlights.
 * - Emits monotonic highlight `seq = lineIndex + 1` to preserve `UNIQUE(session_id, seq)`
 *   across PreCompact and Stop hooks.
 */

import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { redactSecrets } from '../search/tokenizer.js'
import {
  MAX_COMPACT_TOOL_OUTPUT_CHARS,
  MAX_TURN_TOOL_SUMMARY_CHARS,
  compactToolOutput,
} from './agy-transcript-parser.js'

const MAX_CLAUDE_TRANSCRIPT_CACHE_ENTRIES = 64
const BOUNDARY_SIG_BYTES = 16
const MAX_TOOL_USE_INPUT_CHARS = 300

const SYNTHETIC_MEMORY_BLOCK_RE =
  /<(magic-memory-baseline|memory-recall-hint|memory-updates)\b[^>]*>[\s\S]*?<\/\1>/gi
const SYSTEM_REMINDER_BLOCK_RE = /<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi

export interface ClaudeTranscriptEntry {
  readonly lineIndex: number
  readonly role: 'user' | 'assistant' | 'tool_result'
  readonly entryType: 'user' | 'assistant' | 'tool_use' | 'tool_result'
  readonly text: string
  readonly timestamp?: string
}

export interface ClaudeTranscriptHighlight {
  readonly seq: number
  readonly role: 'user' | 'assistant'
  readonly content: string
}

export interface ClaudeIncrementalTranscriptResult {
  readonly resolvedPath: string | null
  readonly startLineIndex: number
  readonly nextLineIndex: number
  readonly totalLines: number
  readonly entries: readonly ClaudeTranscriptEntry[]
  readonly userPrompt: string
  readonly assistantResponse: string
  readonly toolSummary: string
  readonly highlights: readonly ClaudeTranscriptHighlight[]
  readonly hasAssistantResponse: boolean
}

interface StatMeta {
  readonly ino: bigint
  readonly size: number
  readonly mtimeNs: bigint
}

interface ClaudeTranscriptIndexEntry {
  readonly ino: bigint
  size: number
  mtimeNs: bigint
  completeByteOffset: number
  completeLineCount: number
  endsWithNewline: boolean
  totalLines: number
  /** Byte offsets of line starts; length is `totalLines + 1` with `lineOffsets[totalLines] === size`. */
  lineOffsets: number[]
  boundarySig: Buffer
}

const claudeTranscriptIndexCache = new Map<string, ClaudeTranscriptIndexEntry>()

/** Clear the in-process Claude transcript byte-offset cache (primarily for tests/diagnostics). */
export function clearClaudeTranscriptParserCache(): void {
  claudeTranscriptIndexCache.clear()
}

function statRegularFile(filePath: string): StatMeta | null {
  try {
    const st = statSync(filePath, { bigint: true })
    if (!st.isFile()) return null
    return { ino: st.ino, size: Number(st.size), mtimeNs: st.mtimeNs }
  } catch {
    return null
  }
}

function readRangeSync(filePath: string, offset: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0)
  let fd: number | null = null
  try {
    fd = openSync(filePath, 'r')
    const buf = Buffer.allocUnsafe(length)
    let totalRead = 0
    while (totalRead < length) {
      const n = readSync(fd, buf, totalRead, length - totalRead, offset + totalRead)
      if (n <= 0) break
      totalRead += n
    }
    return totalRead === length ? buf : buf.subarray(0, totalRead)
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

function scanBufferLines(
  buf: Buffer,
  baseOffset: number,
  baseLineCount: number,
  lineOffsets: number[],
): {
  readonly completeByteOffset: number
  readonly completeLineCount: number
  readonly totalLines: number
  readonly endsWithNewline: boolean
} {
  const len = buf.byteLength
  if (len === 0) {
    return {
      completeByteOffset: baseOffset,
      completeLineCount: baseLineCount,
      totalLines: baseLineCount,
      endsWithNewline: true,
    }
  }

  let lineStartRel = 0
  let lineIdx = baseLineCount
  let completeRelEnd = 0
  let completeLines = baseLineCount

  while (lineStartRel < len) {
    const nlRel = buf.indexOf(0x0a, lineStartRel)
    if (nlRel === -1) {
      lineOffsets.push(baseOffset + len)
      lineIdx += 1
      return {
        completeByteOffset: baseOffset + completeRelEnd,
        completeLineCount: completeLines,
        totalLines: lineIdx,
        endsWithNewline: false,
      }
    }
    const nextRel = nlRel + 1
    lineOffsets.push(baseOffset + nextRel)
    lineIdx += 1
    completeLines = lineIdx
    completeRelEnd = nextRel
    lineStartRel = nextRel
  }

  return {
    completeByteOffset: baseOffset + completeRelEnd,
    completeLineCount: completeLines,
    totalLines: lineIdx,
    endsWithNewline: true,
  }
}

function putClaudeTranscriptCache(key: string, entry: ClaudeTranscriptIndexEntry): void {
  if (!claudeTranscriptIndexCache.has(key) && claudeTranscriptIndexCache.size >= MAX_CLAUDE_TRANSCRIPT_CACHE_ENTRIES) {
    const oldest = claudeTranscriptIndexCache.keys().next().value
    if (oldest !== undefined) claudeTranscriptIndexCache.delete(oldest)
  }
  claudeTranscriptIndexCache.set(key, entry)
}

function syncClaudeTranscriptIndex(filePath: string, st: StatMeta): ClaudeTranscriptIndexEntry {
  const cached = claudeTranscriptIndexCache.get(filePath)
  if (cached && cached.ino === st.ino && cached.size === st.size && cached.mtimeNs === st.mtimeNs) {
    return cached
  }

  // Incremental tail-only append fast path with 16-byte pre-boundary signature verification.
  if (cached && cached.ino === st.ino && st.size >= cached.completeByteOffset && cached.completeByteOffset > 0) {
    const sigLen = cached.boundarySig.byteLength
    const readFrom = cached.completeByteOffset - sigLen
    const readLen = st.size - readFrom
    const chunk = readRangeSync(filePath, readFrom, readLen)
    const sigMatches =
      sigLen === 0
      || (chunk.byteLength >= sigLen && chunk.subarray(0, sigLen).equals(cached.boundarySig))

    if (sigMatches) {
      const tail = chunk.subarray(sigLen)
      cached.lineOffsets.length = cached.completeLineCount + 1
      const res = scanBufferLines(
        tail,
        cached.completeByteOffset,
        cached.completeLineCount,
        cached.lineOffsets,
      )
      const nextSigEnd = res.completeByteOffset - readFrom
      const nextSigStart = Math.max(0, nextSigEnd - BOUNDARY_SIG_BYTES)
      if (nextSigEnd > nextSigStart && nextSigEnd <= chunk.byteLength) {
        cached.boundarySig = Buffer.from(chunk.subarray(nextSigStart, nextSigEnd))
      }
      cached.size = st.size
      cached.mtimeNs = st.mtimeNs
      cached.completeByteOffset = res.completeByteOffset
      cached.completeLineCount = res.completeLineCount
      cached.totalLines = res.totalLines
      cached.endsWithNewline = res.endsWithNewline
      return cached
    }
  }

  const buf = st.size > 0 ? readRangeSync(filePath, 0, st.size) : Buffer.alloc(0)
  const lineOffsets: number[] = [0]
  const res = scanBufferLines(buf, 0, 0, lineOffsets)
  const sigStart = Math.max(0, res.completeByteOffset - BOUNDARY_SIG_BYTES)
  const boundarySig = res.completeByteOffset > sigStart
    ? Buffer.from(buf.subarray(sigStart, res.completeByteOffset))
    : Buffer.alloc(0)

  const entry: ClaudeTranscriptIndexEntry = {
    ino: st.ino,
    size: st.size,
    mtimeNs: st.mtimeNs,
    completeByteOffset: res.completeByteOffset,
    completeLineCount: res.completeLineCount,
    endsWithNewline: res.endsWithNewline,
    totalLines: res.totalLines,
    lineOffsets,
    boundarySig,
  }
  putClaudeTranscriptCache(filePath, entry)
  return entry
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseLineAsRecord(line: string): Record<string, unknown> | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Strip paired synthetic Magic Memory envelopes (`<magic-memory-baseline>...</magic-memory-baseline>`,
 * `<memory-recall-hint>...</memory-recall-hint>`, `<memory-updates>...</memory-updates>`) and
 * optionally Claude Code `<system-reminder>` wrappers, while preserving unclosed prose or inline
 * code mentions of those tag names.
 */
export function stripClaudeSyntheticMemoryTags(raw: string, stripSystemReminder = false): string {
  if (!raw) return ''
  let cleaned = raw.replace(SYNTHETIC_MEMORY_BLOCK_RE, '')
  if (stripSystemReminder) {
    cleaned = cleaned.replace(SYSTEM_REMINDER_BLOCK_RE, '')
  }
  return cleaned.replace(/\n{3,}/g, '\n\n').trim()
}

function extractToolResultRawText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string' && block['text'].length > 0) {
      parts.push(block['text'])
    }
  }
  return parts.join('\n')
}

function formatToolUseInput(input: unknown): string {
  if (input === null || input === undefined) return ''
  if (typeof input === 'string') {
    const cleaned = redactSecrets(stripClaudeSyntheticMemoryTags(input, true))
    return compactToolOutput(cleaned, MAX_TOOL_USE_INPUT_CHARS)
  }
  if (isRecord(input) && Object.keys(input).length === 0) return ''
  try {
    const serialized = JSON.stringify(input)
    if (!serialized || serialized === '{}') return ''
    return compactToolOutput(redactSecrets(serialized), MAX_TOOL_USE_INPUT_CHARS)
  } catch {
    return ''
  }
}

/** Count JSONL lines in a Claude Code session transcript file (0 if absent/unreadable). */
export function countClaudeTranscriptLines(transcriptPath?: string | null): number {
  const raw = transcriptPath?.trim()
  if (!raw) return 0
  const st = statRegularFile(raw)
  if (!st) return 0
  try {
    return syncClaudeTranscriptIndex(raw, st).totalLines
  } catch {
    return 0
  }
}

/**
 * Incrementally parse a Claude Code JSONL transcript starting from 0-based `fromLine`.
 * Returns extracted entries, combined user/assistant turn fields, compact tool summary,
 * and monotonic highlights (`seq = lineIndex + 1`).
 */
export function parseClaudeTranscriptIncremental(
  transcriptPath: string | undefined | null,
  fromLine = 0,
): ClaudeIncrementalTranscriptResult {
  const normalizedStart = Math.max(0, Math.floor(fromLine))
  const empty = (resolvedPath: string | null, startLine: number, totalLines: number): ClaudeIncrementalTranscriptResult => ({
    resolvedPath,
    startLineIndex: startLine,
    nextLineIndex: startLine,
    totalLines,
    entries: [],
    userPrompt: '',
    assistantResponse: '',
    toolSummary: '',
    highlights: [],
    hasAssistantResponse: false,
  })

  const raw = transcriptPath?.trim()
  if (!raw) return empty(null, normalizedStart, 0)
  const st = statRegularFile(raw)
  if (!st) return empty(null, normalizedStart, 0)

  let idx: ClaudeTranscriptIndexEntry
  try {
    idx = syncClaudeTranscriptIndex(raw, st)
  } catch {
    return empty(raw, normalizedStart, 0)
  }

  const effectiveStart = normalizedStart > idx.totalLines ? 0 : normalizedStart
  if (idx.totalLines === 0 || effectiveStart >= idx.totalLines) {
    return empty(raw, effectiveStart, idx.totalLines)
  }

  const startByte = idx.lineOffsets[effectiveStart] ?? 0
  const endByte = idx.size
  let sliceBuf: Buffer
  try {
    sliceBuf = readRangeSync(raw, startByte, endByte - startByte)
  } catch {
    return empty(raw, effectiveStart, idx.totalLines)
  }

  const entries: ClaudeTranscriptEntry[] = []
  const userParts: string[] = []
  const assistantParts: string[] = []
  const toolParts: string[] = []
  const highlights: ClaudeTranscriptHighlight[] = []
  let nextLineIndex = effectiveStart

  for (let lineIndex = effectiveStart; lineIndex < idx.totalLines; lineIndex++) {
    const absStart = idx.lineOffsets[lineIndex] ?? startByte
    const absEnd = idx.lineOffsets[lineIndex + 1] ?? endByte
    const relStart = Math.max(0, absStart - startByte)
    const relEnd = Math.min(sliceBuf.byteLength, absEnd - startByte)
    const line = sliceBuf.subarray(relStart, relEnd).toString('utf8')
    if (!line.trim()) {
      nextLineIndex = lineIndex + 1
      continue
    }

    const obj = parseLineAsRecord(line)
    if (!obj) {
      if (!idx.endsWithNewline && lineIndex === idx.totalLines - 1) break
      nextLineIndex = lineIndex + 1
      continue
    }

    nextLineIndex = lineIndex + 1
    const rawType = obj['type']
    if (rawType !== 'user' && rawType !== 'assistant') continue
    if (
      obj['isMeta'] === true
      || obj['isSidechain'] === true
      || obj['isCompactSummary'] === true
      || obj['isApiErrorMessage'] === true
    ) {
      continue
    }

    const messageObj = isRecord(obj['message']) ? obj['message'] : null
    if (rawType === 'assistant' && messageObj?.['model'] === '<synthetic>') continue

    const timestamp = typeof obj['timestamp'] === 'string' ? obj['timestamp'] : undefined
    const rawContent = messageObj && 'content' in messageObj ? messageObj['content'] : obj['content']
    const textParts: string[] = []

    if (typeof rawContent === 'string') {
      const cleaned = redactSecrets(stripClaudeSyntheticMemoryTags(rawContent, rawType === 'user'))
      if (cleaned) textParts.push(cleaned)
    } else if (Array.isArray(rawContent)) {
      for (const block of rawContent) {
        if (!isRecord(block)) continue
        const blockType = block['type']
        if (blockType === 'text' && typeof block['text'] === 'string') {
          const cleaned = redactSecrets(stripClaudeSyntheticMemoryTags(block['text'], rawType === 'user'))
          if (cleaned) textParts.push(cleaned)
        } else if (blockType === 'tool_use' && rawType === 'assistant') {
          const name = typeof block['name'] === 'string' && block['name'].trim() ? block['name'].trim() : 'tool'
          const compactInput = formatToolUseInput(block['input'])
          const summaryLine = compactInput ? `[tool_use:${name}] ${compactInput}` : `[tool_use:${name}]`
          toolParts.push(summaryLine)
          entries.push({
            lineIndex,
            role: 'tool_result',
            entryType: 'tool_use',
            text: summaryLine,
            timestamp,
          })
        } else if (blockType === 'tool_result') {
          const rawToolText = extractToolResultRawText(block['content'])
          const cleanedTool = redactSecrets(stripClaudeSyntheticMemoryTags(rawToolText, true))
          const compact = compactToolOutput(cleanedTool, MAX_COMPACT_TOOL_OUTPUT_CHARS)
          if (compact) {
            const prefix = block['is_error'] === true ? '[tool_result:error]' : '[tool_result]'
            const summaryLine = `${prefix} ${compact}`
            toolParts.push(summaryLine)
            entries.push({
              lineIndex,
              role: 'tool_result',
              entryType: 'tool_result',
              text: summaryLine,
              timestamp,
            })
          }
        }
      }
    }

    const joinedText = textParts.join('\n\n').trim()
    if (!joinedText) continue

    if (rawType === 'user') {
      userParts.push(joinedText)
      entries.push({
        lineIndex,
        role: 'user',
        entryType: 'user',
        text: joinedText,
        timestamp,
      })
      highlights.push({ seq: lineIndex + 1, role: 'user', content: joinedText })
    } else {
      assistantParts.push(joinedText)
      entries.push({
        lineIndex,
        role: 'assistant',
        entryType: 'assistant',
        text: joinedText,
        timestamp,
      })
      highlights.push({ seq: lineIndex + 1, role: 'assistant', content: joinedText })
    }
  }

  const userPrompt = userParts.join('\n\n').trim()
  const assistantResponse = assistantParts.join('\n\n').trim()
  let toolSummary = toolParts.join('\n---\n').trim()
  if (toolSummary.length > MAX_TURN_TOOL_SUMMARY_CHARS) {
    toolSummary = `${toolSummary.slice(0, MAX_TURN_TOOL_SUMMARY_CHARS - 3).trimEnd()}...`
  }

  return {
    resolvedPath: raw,
    startLineIndex: effectiveStart,
    nextLineIndex,
    totalLines: idx.totalLines,
    entries,
    userPrompt,
    assistantResponse,
    toolSummary,
    highlights,
    hasAssistantResponse: assistantResponse.length > 0,
  }
}
