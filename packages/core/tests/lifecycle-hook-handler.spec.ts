import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryEngine } from '../src/engine/memory-engine.js'
import {
  clearClaudeTranscriptParserCache,
  countClaudeTranscriptLines,
  parseClaudeTranscriptIncremental,
  stripClaudeSyntheticMemoryTags,
} from '../src/hooks/claude-transcript-parser.js'
import { handleLifecycleHookEvent } from '../src/hooks/lifecycle-hook-handler.js'
import type { FetchLike } from '../src/search/embedding.js'
import {
  CUSTOM_HARNESS_ID_RE,
  GLOBAL_PROJECT_ID,
  KNOWN_HARNESS_IDS,
  normalizeHarnessId,
} from '../src/shared/types.js'

const tempDirs: string[] = []
const engines: MemoryEngine[] = []

function makeTempDir(prefix = 'mm-lifecycle-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeEngine(
  config: ConstructorParameters<typeof MemoryEngine>[0] = { dbPath: ':memory:' },
  deps: ConstructorParameters<typeof MemoryEngine>[1] = {},
): MemoryEngine {
  const engine = new MemoryEngine(config, deps)
  engines.push(engine)
  return engine
}

function makeContainerDir(): string {
  const container = makeTempDir('mm-container-')
  mkdirSync(join(container, 'repo-alpha', '.git'), { recursive: true })
  mkdirSync(join(container, 'repo-beta', '.git'), { recursive: true })
  return container
}

function jsonl(entries: readonly Record<string, unknown>[]): string {
  return `${entries.map(e => JSON.stringify(e)).join('\n')}\n`
}

afterEach(() => {
  clearClaudeTranscriptParserCache()
  while (engines.length > 0) engines.pop()!.dispose()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('KNOWN_HARNESS_IDS and normalizeHarnessId', () => {
  it('accepts all known harness IDs, normalizes case/whitespace, and validates custom IDs', () => {
    expect(KNOWN_HARNESS_IDS).toEqual([
      'dsh',
      'agy',
      'pi',
      'claude-code',
      'codex',
      'gemini-cli',
      'opencode',
      'cursor',
      'hermes',
      'mcp',
      'cli',
      'unknown',
    ])

    for (const id of KNOWN_HARNESS_IDS) {
      expect(CUSTOM_HARNESS_ID_RE.test(id)).toBe(true)
      expect(normalizeHarnessId(id)).toBe(id)
      expect(normalizeHarnessId(`  ${id.toUpperCase()}  `)).toBe(id)
    }

    expect(normalizeHarnessId('a')).toBe('a')
    expect(normalizeHarnessId('  Custom-Agent-01 ')).toBe('custom-agent-01')
    expect(normalizeHarnessId('a'.repeat(32))).toBe('a'.repeat(32))

    // Invalid formats or types
    for (const bad of [
      '',
      '   ',
      '1agent',
      '-leading-dash',
      'under_score',
      'has space',
      'bad/slash',
      'a'.repeat(33),
      null,
      undefined,
      123,
      {},
      ['pi'],
    ]) {
      expect(normalizeHarnessId(bad)).toBeUndefined()
    }
  })
})

describe('handleLifecycleHookEvent -- baseline, reanchor, container/ephemeral/plugin protection, and subagent policy', () => {
  it('commits baseline, tracks transcript watermark, supports reanchor, and honors injectOnStart/reanchorAfterCompaction flags', async () => {
    const dir = makeTempDir('mm-base-proj-')
    const transcriptPath = join(dir, 'claude-session.jsonl')
    writeFileSync(
      transcriptPath,
      jsonl([
        { type: 'user', message: { role: 'user', content: 'Initialize session' } },
        { type: 'assistant', message: { role: 'assistant', content: 'Ready.' } },
      ]),
      'utf8',
    )

    const engine = makeEngine()
    const proj = await engine.resolveAndRegisterProject(dir)
    const ruleMem = engine.writeMemory({
      projectId: proj.projectId,
      category: 'PROJECT_RULES',
      content: 'Always run pnpm test before publishing packages.',
      importance: 85,
      sourceKind: 'user',
    }).memory
    const profileMem = engine.writeMemory({
      projectId: GLOBAL_PROJECT_ID,
      category: 'USER_PROFILE',
      content: 'User prefers concise TypeScript solutions.',
      importance: 80,
      scope: 'global',
      sourceKind: 'user',
    }).memory

    const startRes = await handleLifecycleHookEvent(engine, {
      action: 'baseline',
      sourceHarness: 'claude-code',
      sessionId: 'cc-sess-1',
      cwd: dir,
      transcriptPath,
    })
    expect(startRes.ok).toBe(true)
    expect(startRes.action).toBe('baseline')
    expect(startRes.projectId).toBe(proj.projectId)
    expect(startRes.injected).toBe(true)
    expect(startRes.text).toContain('<magic-memory-baseline>')
    expect(startRes.text).toContain('Always run pnpm test')
    expect(startRes.text).toContain('concise TypeScript solutions')
    expect(startRes.includedIds).toEqual(expect.arrayContaining([ruleMem.id, profileMem.id]))
    expect(startRes.nextTranscriptLine).toBe(2)

    const stateAfterStart = engine.getSessionState('cc-sess-1')
    expect(stateAfterStart?.sourceHarness).toBe('claude-code')
    expect(stateAfterStart?.lastTranscriptLine).toBe(2)
    expect(stateAfterStart?.totalSteps).toBe(1)
    expect(stateAfterStart?.reanchorCount).toBe(0)

    // Seed hintedKeys, then reanchor after compaction -> reanchorCount increments and hintedKeys resets
    engine.updateSessionState('cc-sess-1', proj.projectId, false, {
      hintedKeys: ['memory:999'],
    })
    appendFileSync(
      transcriptPath,
      jsonl([{ type: 'summary', summary: 'Compacted history' }]),
      'utf8',
    )

    const reanchorRes = await handleLifecycleHookEvent(engine, {
      action: 'baseline',
      sourceHarness: 'claude-code',
      sessionId: 'cc-sess-1',
      cwd: dir,
      isReanchor: true,
      transcriptPath,
    })
    expect(reanchorRes.injected).toBe(true)
    expect(reanchorRes.nextTranscriptLine).toBe(3)
    const stateAfterReanchor = engine.getSessionState('cc-sess-1')
    expect(stateAfterReanchor?.reanchorCount).toBe(1)
    expect(stateAfterReanchor?.hintedKeys).toEqual([])
    expect(stateAfterReanchor?.totalSteps).toBe(2)
    expect(stateAfterReanchor?.lastTranscriptLine).toBe(3)

    // Disable injectOnStart and reanchorAfterCompaction -> skipped while updating telemetry
    await engine.updateSettings({ injectOnStart: false, reanchorAfterCompaction: false })
    const skipStart = await handleLifecycleHookEvent(engine, {
      action: 'baseline',
      sourceHarness: 'pi',
      sessionId: 'pi-sess-disabled',
      projectId: proj.projectId,
    })
    expect(skipStart.injected).toBe(false)
    expect(skipStart.skippedReason).toBe('inject_on_start_disabled')
    expect(engine.getSessionState('pi-sess-disabled')?.totalSteps).toBe(1)

    const skipReanchor = await handleLifecycleHookEvent(engine, {
      action: 'baseline',
      sourceHarness: 'pi',
      sessionId: 'pi-sess-disabled',
      projectId: proj.projectId,
      isReanchor: true,
    })
    expect(skipReanchor.injected).toBe(false)
    expect(skipReanchor.skippedReason).toBe('reanchor_disabled')
    expect(engine.getSessionState('pi-sess-disabled')?.totalSteps).toBe(2)
  })

  it('protects multi-repo container dirs, ephemeral scratch dirs, and plugin install roots', async () => {
    const containerDir = makeContainerDir()
    const pluginRoot = makeTempDir('mm-plugin-root-')
    const ephemeralScratch = join(makeTempDir('mm-eph-'), '.gemini', 'antigravity', 'brain', 'conv-42', 'scratch')
    mkdirSync(ephemeralScratch, { recursive: true })

    const engine = makeEngine()
    engine.writeMemory({
      projectId: GLOBAL_PROJECT_ID,
      category: 'USER_PROFILE',
      content: 'Prefer deterministic tests with zero network flakiness.',
      importance: 85,
      scope: 'global',
      sourceKind: 'user',
    })

    // 1. Multi-repo container dir with 0 active project memories -> container mode
    const containerBase = await handleLifecycleHookEvent(engine, {
      action: 'baseline',
      sourceHarness: 'pi',
      sessionId: 'sess-container',
      cwd: containerDir,
    })
    expect(containerBase.injected).toBe(true)
    expect(containerBase.text).toContain('Multi-repo container workspace detected')
    expect(containerBase.text).toContain('deterministic tests')
    expect(containerBase.text).not.toContain('<project-memory')

    // Container dir skips ingest_turn enqueueing
    const containerIngest = await handleLifecycleHookEvent(engine, {
      action: 'ingest_turn',
      sourceHarness: 'pi',
      sessionId: 'sess-container',
      cwd: containerDir,
      userPrompt: 'Inspect both child repos',
      assistantResponse: 'Checked repo-alpha and repo-beta.',
    })
    expect(containerIngest.enqueued).toBe(false)
    expect(containerIngest.skippedReason).toBe('container_dir')
    expect(engine.turnQueue.getQueueStats().total).toBe(0)

    // Once container dir owns >= 1 active project memory, isEffectiveContainerDir flips to false
    const containerProjId = containerBase.projectId
    engine.writeMemory({
      projectId: containerProjId,
      category: 'PROJECT_RULES',
      content: 'Container root orchestrates shared monorepo tooling scripts.',
      importance: 85,
      sourceKind: 'user',
    })
    const containerAfterMem = await handleLifecycleHookEvent(engine, {
      action: 'baseline',
      sourceHarness: 'pi',
      sessionId: 'sess-container-2',
      cwd: containerDir,
    })
    expect(containerAfterMem.text).toContain('<project-memory')
    expect(containerAfterMem.text).toContain('shared monorepo tooling scripts')

    // 2. Ephemeral scratch dir falls back to GLOBAL_PROJECT_ID without registering ghost project
    const ephBase = await handleLifecycleHookEvent(engine, {
      action: 'baseline',
      sourceHarness: 'agy',
      sessionId: 'sess-eph',
      cwd: ephemeralScratch,
    })
    expect(ephBase.projectId).toBe(GLOBAL_PROJECT_ID)
    expect(ephBase.text).toContain('global-only mode')
    expect(engine.listProjects().some(p => p.displayName === 'scratch')).toBe(false)

    // 3. PLUGIN_ROOT falls back to GLOBAL_PROJECT_ID
    const pluginBase = await handleLifecycleHookEvent(
      engine,
      {
        action: 'baseline',
        sourceHarness: 'claude-code',
        sessionId: 'sess-plugin-root',
        cwd: pluginRoot,
      },
      { env: { ...process.env, PLUGIN_ROOT: pluginRoot } },
    )
    expect(pluginBase.projectId).toBe(GLOBAL_PROJECT_ID)
    expect(pluginBase.text).toContain('global-only mode')
  })

  it('honors cfg.enabled, internal env guard, and cfg.subagentPolicy across all actions', async () => {
    const engine = makeEngine()
    engine.upsertProject('p-sub', 'SubRepo', '/sub-repo')
    engine.writeMemory({
      projectId: 'p-sub',
      category: 'PROJECT_RULES',
      content: 'Always verify subagent isolation rules in unit tests.',
      importance: 90,
      sourceKind: 'user',
    })

    // Default subagentPolicy is 'search-only' (!== 'full') -> skips all three actions while updating telemetry
    const subBase = await handleLifecycleHookEvent(engine, {
      action: 'baseline',
      sourceHarness: 'claude-code',
      sessionId: 'cc-sub-1',
      projectId: 'p-sub',
      isSubagent: true,
    })
    expect(subBase.skippedReason).toBe('subagent_policy')
    expect(subBase.injected).toBe(false)

    const subRecall = await handleLifecycleHookEvent(engine, {
      action: 'recall',
      sourceHarness: 'claude-code',
      sessionId: 'cc-sub-1',
      projectId: 'p-sub',
      prompt: 'What are the subagent isolation rules?',
    })
    expect(subRecall.skippedReason).toBe('subagent_policy')
    expect(subRecall.injected).toBe(false)

    const subIngest = await handleLifecycleHookEvent(engine, {
      action: 'ingest_turn',
      sourceHarness: 'claude-code',
      sessionId: 'cc-sub-1',
      projectId: 'p-sub',
      userPrompt: 'Run subagent scan',
      assistantResponse: 'Finished subagent scan cleanly.',
    })
    expect(subIngest.skippedReason).toBe('subagent_policy')
    expect(subIngest.enqueued).toBe(false)

    const subState = engine.getSessionState('cc-sub-1')
    expect(subState?.isSubagent).toBe(true)
    expect(subState?.totalSteps).toBe(2)
    expect(subState?.deferSteps).toBe(1)

    // Switch subagentPolicy to 'full' -> baseline now injects
    await engine.updateSettings({ subagentPolicy: 'full' })
    const subFull = await handleLifecycleHookEvent(engine, {
      action: 'baseline',
      sourceHarness: 'claude-code',
      sessionId: 'cc-sub-1',
      projectId: 'p-sub',
      isSubagent: true,
    })
    expect(subFull.injected).toBe(true)
    expect(subFull.text).toContain('subagent isolation rules')

    // Disable engine globally -> skipped
    await engine.updateSettings({ enabled: false })
    const disabledRes = await handleLifecycleHookEvent(engine, {
      action: 'baseline',
      sourceHarness: 'pi',
      sessionId: 'pi-disabled',
      projectId: 'p-sub',
    })
    expect(disabledRes.skippedReason).toBe('disabled')
    expect(disabledRes.injected).toBe(false)

    // Internal invocation env guard -> skipped
    await engine.updateSettings({ enabled: true })
    const internalRes = await handleLifecycleHookEvent(
      engine,
      {
        action: 'baseline',
        sourceHarness: 'pi',
        sessionId: 'pi-internal',
        projectId: 'p-sub',
      },
      { env: { ...process.env, MAGIC_MEMORY_INTERNAL: '1' } },
    )
    expect(internalRes.skippedReason).toBe('internal_invocation')
  })
})

describe('handleLifecycleHookEvent -- recall with Decision 2 active gate and session dedup', () => {
  it('recalls non-baseline memories, applies active Decision 2 gate with cache, and deduplicates hinted keys', async () => {
    let decisionCalls = 0
    const seenInputs: string[] = []
    const mockFetch: FetchLike = async (_url, init) => {
      decisionCalls += 1
      const bodyStr = typeof init?.body === 'string' ? init.body : ''
      const parsed = JSON.parse(bodyStr) as { input?: string; questions?: Record<string, unknown> }
      const inputDoc = typeof parsed.input === 'string' ? parsed.input : ''
      seenInputs.push(inputDoc)
      const linesByKey = new Map<string, string>()
      for (const line of inputDoc.split('\n')) {
        const match = /^\[(c\d+)\]\s+(.*)$/.exec(line)
        if (match?.[1]) linesByKey.set(match[1], match[2] ?? '')
      }
      const answers: Record<string, unknown> = {}
      for (const k of Object.keys(parsed.questions ?? {})) {
        const candLine = linesByKey.get(k) ?? ''
        const isQuartzPort = /29111/i.test(candLine)
        answers[k] = {
          type: 'choice',
          choice: isQuartzPort ? 'inject' : 'unrelated',
          probabilities: isQuartzPort
            ? { inject: 0.93, borderline: 0.05, unrelated: 0.02 }
            : { inject: 0.04, borderline: 0.06, unrelated: 0.9 },
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ answers, usage: { total_input_tokens: 64 } }),
        text: async () => '{}',
      }
    }

    const engine = makeEngine(
      {
        dbPath: ':memory:',
        autoSearch: { enabled: true, scoreThreshold: 0.25, maxHints: 3, minPromptChars: 8 },
        decision: {
          mode: 'active',
          endpoint: 'https://mock.gemini/v1beta/decisions',
          model: 'gemini-decision-2',
          apiKey: 'dec-test-key',
          autoSearchThreshold: 0.5,
          autoSearchGate: true,
        },
      },
      { fetchImpl: mockFetch },
    )
    const pid = 'p-recall-dec'
    engine.upsertProject(pid, 'RecallDecRepo', '/recall-dec')

    const baseRule = engine.writeMemory({
      projectId: pid,
      category: 'PROJECT_RULES',
      content: 'Quartz scheduler baseline rule already loaded at session start.',
      importance: 90,
      sourceKind: 'user',
    }).memory
    const portMem = engine.writeMemory({
      projectId: pid,
      category: 'CONFIG_VALUES',
      content: 'Quartz scheduler metrics endpoint binds to port 29111 on loopback.',
      importance: 60,
      sourceKind: 'agent',
    }).memory
    const noiseMem = engine.writeMemory({
      projectId: pid,
      category: 'CONFIG_VALUES',
      content: 'Quartz legacy wallpaper theme uses pale slate colors.',
      importance: 55,
      sourceKind: 'agent',
    }).memory

    // 1. Baseline loads baseRule (not CONFIG_VALUES)
    const baseRes = await handleLifecycleHookEvent(engine, {
      action: 'baseline',
      sourceHarness: 'pi',
      sessionId: 'pi-rec-1',
      projectId: pid,
    })
    expect(baseRes.includedIds).toContain(baseRule.id)
    expect(baseRes.includedIds).not.toContain(portMem.id)

    // 2. First recall injects portMem via Decision 2 and suppresses noiseMem + already-injected baseRule
    const q = 'Which port does the quartz scheduler metrics endpoint listen on?'
    const rec1 = await handleLifecycleHookEvent(engine, {
      action: 'recall',
      sourceHarness: 'pi',
      sessionId: 'pi-rec-1',
      projectId: pid,
      prompt: `${q} api_key=sk-secret-value-1234567890abcdef`,
    })
    expect(rec1.ok).toBe(true)
    expect(rec1.injected).toBe(true)
    expect(rec1.decisionApplied).toBe(true)
    expect(rec1.hitCount).toBe(1)
    expect(rec1.includedIds).toEqual([portMem.id])
    expect(rec1.text).toContain('<memory-recall-hint>')
    expect(rec1.text).toContain('29111')
    expect(rec1.text).not.toContain(noiseMem.content)
    expect(decisionCalls).toBe(1)
    expect(seenInputs[0]).not.toContain('sk-secret-value')

    const s1 = engine.getSessionState('pi-rec-1')
    expect(s1?.totalSteps).toBe(2) // baseline + recall
    expect(s1?.deferSteps).toBe(0)
    expect(s1?.hintedKeys).toContain(`memory:${portMem.id}`)

    // 3. Second recall in same session deduplicates portMem via hintedKeys and increments deferSteps
    const rec2 = await handleLifecycleHookEvent(engine, {
      action: 'recall',
      sourceHarness: 'pi',
      sessionId: 'pi-rec-1',
      projectId: pid,
      prompt: q,
    })
    expect(rec2.injected).toBe(false)
    expect(rec2.hitCount).toBe(0)
    expect(rec2.skippedReason).toBe('no_qualified_hits')
    const s2 = engine.getSessionState('pi-rec-1')
    expect(s2?.totalSteps).toBe(3)
    expect(s2?.deferSteps).toBe(1)

    // 4. Fresh session with identical query hits Decision cache (no extra fetch call!)
    await handleLifecycleHookEvent(engine, {
      action: 'baseline',
      sourceHarness: 'claude-code',
      sessionId: 'cc-rec-2',
      projectId: pid,
    })
    const recFresh = await handleLifecycleHookEvent(engine, {
      action: 'recall',
      sourceHarness: 'claude-code',
      sessionId: 'cc-rec-2',
      projectId: pid,
      prompt: `${q} api_key=sk-secret-value-1234567890abcdef`,
      enableDecisionCache: true,
    })
    expect(recFresh.injected).toBe(true)
    expect(recFresh.decisionApplied).toBe(true)
    expect(recFresh.includedIds).toEqual([portMem.id])
    // Decision cache reused from first session (still 2 calls max: 1 for rec1, 1 for rec2's noiseMem-only check)
    const callsBeforeRepeat = decisionCalls
    await handleLifecycleHookEvent(engine, {
      action: 'baseline',
      sourceHarness: 'codex',
      sessionId: 'codex-rec-3',
      projectId: pid,
    })
    const recThird = await handleLifecycleHookEvent(engine, {
      action: 'recall',
      sourceHarness: 'codex',
      sessionId: 'codex-rec-3',
      projectId: pid,
      prompt: `${q} api_key=sk-secret-value-1234567890abcdef`,
      enableDecisionCache: true,
    })
    expect(recThird.injected).toBe(true)
    expect(decisionCalls).toBe(callsBeforeRepeat)
  })
})

describe('handleLifecycleHookEvent -- structured ingest_turn (Pi / generic harnesses)', () => {
  it('allocates monotonic highlight seqs, strips synthetic tags, redacts secrets, deduplicates turns, and updates telemetry', async () => {
    const engine = makeEngine()
    engine.upsertProject('p-pi', 'PiRepo', '/pi-repo')
    const syntheticGhToken = ['ghp', '1234567890abcdefghij123456'].join('_')

    // Turn 1: omitted highlights -> defaults to [userPrompt, assistantResponse] with seq 1, 2
    const t1 = await handleLifecycleHookEvent(engine, {
      action: 'ingest_turn',
      sourceHarness: 'pi',
      sessionId: 'pi-sess-1',
      projectId: 'p-pi',
      eventId: 'pi:turn-1',
      userPrompt:
        '<magic-memory-baseline>\n<user-profile>- [#1] noise</user-profile>\n</magic-memory-baseline>\nConfigure redis with token sk-live-secret1234567890abcd',
      assistantResponse: 'Configured Redis client and loaded credentials from environment variables.',
      toolSummary: `Edited src/redis.ts with token ${syntheticGhToken}`,
    })
    expect(t1.ok).toBe(true)
    expect(t1.enqueued).toBe(true)
    expect(t1.deduplicated).toBe(false)
    expect(t1.turnId).toBeGreaterThan(0)
    expect(t1.highlightsRecorded).toBe(2)

    const queued1 = engine.turnQueue.getRecentTurns(5, 'p-pi')
    expect(queued1).toHaveLength(1)
    expect(queued1[0]!.sourceHarness).toBe('pi')
    expect(queued1[0]!.eventId).toBe('pi:turn-1')
    expect(queued1[0]!.userPrompt).not.toContain('<magic-memory-baseline>')
    expect(queued1[0]!.userPrompt).toContain('[REDACTED]')
    expect(queued1[0]!.userPrompt).not.toContain('sk-live-secret')
    expect(queued1[0]!.toolSummary).toContain('[REDACTED]')
    expect(queued1[0]!.toolSummary).not.toContain(syntheticGhToken.slice(0, 10))

    const hlAfter1 = engine.storage.db
      .prepare('SELECT seq, role, content, source_harness FROM session_highlights WHERE session_id = ? ORDER BY seq ASC')
      .all('pi-sess-1') as { seq: number; role: string; content: string; source_harness: string }[]
    expect(hlAfter1.map(r => [r.seq, r.role, r.source_harness])).toEqual([
      [1, 'user', 'pi'],
      [2, 'assistant', 'pi'],
    ])
    expect(hlAfter1[0]!.content).toContain('[REDACTED]')

    // Duplicate retry of Turn 1 -> deduplicated in turn_queue, zero duplicate highlights created
    const t1Dup = await handleLifecycleHookEvent(engine, {
      action: 'ingest_turn',
      sourceHarness: 'pi',
      sessionId: 'pi-sess-1',
      projectId: 'p-pi',
      eventId: 'pi:turn-1',
      userPrompt:
        '<magic-memory-baseline>\n<user-profile>- [#1] noise</user-profile>\n</magic-memory-baseline>\nConfigure redis with token sk-live-secret1234567890abcd',
      assistantResponse: 'Configured Redis client and loaded credentials from environment variables.',
      toolSummary: `Edited src/redis.ts with token ${syntheticGhToken}`,
    })
    expect(t1Dup.enqueued).toBe(false)
    expect(t1Dup.deduplicated).toBe(true)
    expect(t1Dup.turnId).toBe(t1.turnId)
    expect(t1Dup.highlightsRecorded).toBe(0)

    // Turn 2: custom highlights with mixed omitted & explicit seq -> monotonic above MAX(seq)=2
    const t2 = await handleLifecycleHookEvent(engine, {
      action: 'ingest_turn',
      sourceHarness: 'pi',
      sessionId: 'pi-sess-1',
      projectId: 'p-pi',
      userPrompt: 'Add rate limiter middleware to API routes.',
      assistantResponse: 'Added sliding-window rate limiter with 100 req/min limit.',
      highlights: [
        { role: 'user', content: 'Add sliding-window rate limiter middleware.' },
        { role: 'assistant', content: 'Enforced 100 req/min limit in api-router.ts.', seq: 10 },
        { role: 'assistant', content: 'Added unit tests verifying HTTP 429 behavior.' },
      ],
    })
    expect(t2.enqueued).toBe(true)
    expect(t2.highlightsRecorded).toBe(3)

    const hlAfter2 = engine.storage.db
      .prepare('SELECT seq, role FROM session_highlights WHERE session_id = ? ORDER BY seq ASC')
      .all('pi-sess-1') as { seq: number; role: string }[]
    expect(hlAfter2).toEqual([
      { seq: 1, role: 'user' },
      { seq: 2, role: 'assistant' },
      { seq: 3, role: 'user' },
      { seq: 10, role: 'assistant' },
      { seq: 11, role: 'assistant' },
    ])

    const sessState = engine.getSessionState('pi-sess-1')
    expect(sessState?.sourceHarness).toBe('pi')
    expect(sessState?.updatedAt).toBeGreaterThan(0)

    // Respects extractor.enabled = false
    await engine.updateSettings({ extractor: { enabled: false } })
    const t3Skipped = await handleLifecycleHookEvent(engine, {
      action: 'ingest_turn',
      sourceHarness: 'pi',
      sessionId: 'pi-sess-1',
      projectId: 'p-pi',
      userPrompt: 'One more question',
      assistantResponse: 'One more answer',
    })
    expect(t3Skipped.enqueued).toBe(false)
    expect(t3Skipped.skippedReason).toBe('extractor_disabled')
    expect(engine.turnQueue.getQueueStats().total).toBe(2)
  })
})

describe('Claude Code incremental JSONL transcript parser & lifecycle ingest_turn', () => {
  it('parses string and block arrays, skips meta/sidechain/synthetic/tool_result-only prompts, strips memory tags, redacts secrets, and guards torn writes', () => {
    const dir = makeTempDir('mm-cc-parse-')
    const file = join(dir, 'session.jsonl')

    writeFileSync(
      file,
      jsonl([
        // Line 0: non-conversational progress
        { type: 'progress', data: { step: 1 } },
        // Line 1: isMeta user entry (skipped)
        { type: 'user', isMeta: true, message: { role: 'user', content: 'Meta slash expansion' } },
        // Line 2: isSidechain user entry (skipped)
        { type: 'user', isSidechain: true, message: { role: 'user', content: 'Sidechain speculation' } },
        // Line 3: pure synthetic memory injection (skipped)
        {
          type: 'user',
          message: {
            role: 'user',
            content: '<magic-memory-baseline>\n<project-memory>Rule 1</project-memory>\n</magic-memory-baseline>',
          },
        },
        // Line 4: genuine user prompt with wrapped recall hint & secret
        {
          type: 'user',
          timestamp: '2026-12-27T10:00:00Z',
          message: {
            role: 'user',
            content: [
              {
                type: 'text',
                text: '<system-reminder>\n<memory-recall-hint>\n- (memory #7) old hint\n</memory-recall-hint>\n</system-reminder>\nFix SQLite timeout using key sk-test-secret1234567890abcd',
              },
            ],
          },
        },
        // Line 5: assistant with thinking + text + tool_use
        {
          type: 'assistant',
          timestamp: '2026-12-27T10:00:02Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Internal hidden reasoning should not leak.' },
              { type: 'text', text: 'Checking database.ts busy_timeout now.' },
              { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'src/storage/database.ts', token: 'sk-live-secret1234567890abcd' } },
            ],
          },
        },
        // Line 6: tool_result-only user entry (MUST NOT become userPrompt or user highlight, goes to toolSummary)
        {
          type: 'user',
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'tu_1', content: [{ type: 'text', text: 'PRAGMA busy_timeout = 5000' }] },
            ],
          },
        },
        // Line 7: synthetic assistant message (skipped)
        {
          type: 'assistant',
          message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'No response requested.' }] },
        },
        // Line 8: final assistant text reply
        {
          type: 'assistant',
          timestamp: '2026-12-27T10:00:05Z',
          message: { role: 'assistant', content: 'Raised busy_timeout to 10000ms and verified WAL checkpointing.' },
        },
      ]),
      'utf8',
    )

    expect(countClaudeTranscriptLines(file)).toBe(9)

    const parsed = parseClaudeTranscriptIncremental(file, 0)
    expect(parsed.startLineIndex).toBe(0)
    expect(parsed.nextLineIndex).toBe(9)
    expect(parsed.hasAssistantResponse).toBe(true)
    expect(parsed.userPrompt).toBe('Fix SQLite timeout using key [REDACTED]')
    expect(parsed.userPrompt).not.toContain('Meta slash')
    expect(parsed.userPrompt).not.toContain('Sidechain')
    expect(parsed.userPrompt).not.toContain('magic-memory-baseline')
    expect(parsed.userPrompt).not.toContain('memory-recall-hint')
    expect(parsed.userPrompt).not.toContain('PRAGMA busy_timeout')

    expect(parsed.assistantResponse).toBe(
      'Checking database.ts busy_timeout now.\n\nRaised busy_timeout to 10000ms and verified WAL checkpointing.',
    )
    expect(parsed.assistantResponse).not.toContain('Internal hidden reasoning')
    expect(parsed.assistantResponse).not.toContain('No response requested')

    expect(parsed.toolSummary).toContain('[tool_use:Read]')
    expect(parsed.toolSummary).toContain('[REDACTED]')
    expect(parsed.toolSummary).toContain('[tool_result] PRAGMA busy_timeout = 5000')

    // Monotonic seq = lineIndex + 1: line 4 -> seq 5, line 5 -> seq 6, line 8 -> seq 9
    expect(parsed.highlights).toEqual([
      { seq: 5, role: 'user', content: 'Fix SQLite timeout using key [REDACTED]' },
      { seq: 6, role: 'assistant', content: 'Checking database.ts busy_timeout now.' },
      { seq: 9, role: 'assistant', content: 'Raised busy_timeout to 10000ms and verified WAL checkpointing.' },
    ])

    // Torn-write protection: append partial JSON without trailing newline -> nextLineIndex stops before it
    appendFileSync(file, '{"type":"user","message":{"role":"user","content":"Half written', 'utf8')
    const partial = parseClaudeTranscriptIncremental(file, 9)
    expect(partial.startLineIndex).toBe(9)
    expect(partial.nextLineIndex).toBe(9)
    expect(partial.entries).toHaveLength(0)

    // Finish flushing line 9 + line 10 -> incremental parse resumes seamlessly from line 9
    appendFileSync(
      file,
      ' prompt"}}\n{"type":"assistant","message":{"role":"assistant","content":"Completed torn-write recovery."}}\n',
      'utf8',
    )
    const resumed = parseClaudeTranscriptIncremental(file, 9)
    expect(resumed.startLineIndex).toBe(9)
    expect(resumed.nextLineIndex).toBe(11)
    expect(resumed.userPrompt).toBe('Half written prompt')
    expect(resumed.assistantResponse).toBe('Completed torn-write recovery.')
    expect(resumed.highlights.map(h => h.seq)).toEqual([10, 11])
  })

  it('handles PreCompact + Stop idempotency, lastAssistantMessage fallback, and extractor-disabled watermark advancement', async () => {
    const dir = makeTempDir('mm-cc-e2e-')
    const transcriptPath = join(dir, 'cc-e2e.jsonl')
    const engine = makeEngine()
    const proj = await engine.resolveAndRegisterProject(dir)

    // Turn 1 written to JSONL
    writeFileSync(
      transcriptPath,
      jsonl([
        {
          type: 'user',
          message: {
            role: 'user',
            content: '<memory-recall-hint>\n- (memory #2) old\n</memory-recall-hint>\nMigrate queue worker to WAL leases.',
          },
        },
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Migrated QueueWorker to atomic SQLite leases with heartbeat renewal.' },
            ],
          },
        },
      ]),
      'utf8',
    )

    // 1. PreCompact ingests Turn 1 cleanly
    const preCompact = await handleLifecycleHookEvent(engine, {
      action: 'ingest_turn',
      sourceHarness: 'claude-code',
      sessionId: 'cc-e2e-1',
      cwd: dir,
      transcriptPath,
      reason: 'pre_compact',
    })
    expect(preCompact.ok).toBe(true)
    expect(preCompact.enqueued).toBe(true)
    expect(preCompact.deduplicated).toBe(false)
    expect(preCompact.highlightsRecorded).toBe(2)
    expect(preCompact.nextTranscriptLine).toBe(2)
    expect(engine.getSessionState('cc-e2e-1')?.lastTranscriptLine).toBe(2)

    // 2. Immediate Stop with no new lines -> strictly idempotent no-op
    const stopIdempotent = await handleLifecycleHookEvent(engine, {
      action: 'ingest_turn',
      sourceHarness: 'claude-code',
      sessionId: 'cc-e2e-1',
      cwd: dir,
      transcriptPath,
      reason: 'stop',
    })
    expect(stopIdempotent.enqueued).toBe(false)
    expect(stopIdempotent.highlightsRecorded).toBe(0)
    expect(stopIdempotent.skippedReason).toBe('no_new_transcript_lines')
    expect(stopIdempotent.nextTranscriptLine).toBe(2)
    expect(engine.turnQueue.getQueueStats().total).toBe(1)

    // 3. Turn 2: user line flushed, assistant line NOT flushed yet -> Stop supplies lastAssistantMessage
    appendFileSync(
      transcriptPath,
      jsonl([
        { type: 'user', message: { role: 'user', content: 'Verify snapshot restore epoch bumping works.' } },
      ]),
      'utf8',
    )
    const stopFallback = await handleLifecycleHookEvent(engine, {
      action: 'ingest_turn',
      sourceHarness: 'claude-code',
      sessionId: 'cc-e2e-1',
      cwd: dir,
      transcriptPath,
      lastAssistantMessage: 'Verified restoreSnapshot bumps db_epoch and reopens peer handles.',
      reason: 'stop',
    })
    expect(stopFallback.enqueued).toBe(true)
    expect(stopFallback.highlightsRecorded).toBe(2)
    expect(stopFallback.nextTranscriptLine).toBe(3)

    const turnsAfter2 = engine.turnQueue.getRecentTurns(10, proj.projectId)
    expect(turnsAfter2).toHaveLength(2)
    expect(turnsAfter2[0]!.userPrompt).toBe('Verify snapshot restore epoch bumping works.')
    expect(turnsAfter2[0]!.assistantResponse).toBe('Verified restoreSnapshot bumps db_epoch and reopens peer handles.')
    expect(turnsAfter2[1]!.userPrompt).toBe('Migrate queue worker to WAL leases.')

    // Verify UNIQUE(session_id, seq) preserved monotonic seqs across PreCompact + Stop
    const hlRows = engine.storage.db
      .prepare('SELECT seq, role, source_harness FROM session_highlights WHERE session_id = ? ORDER BY seq ASC')
      .all('cc-e2e-1') as { seq: number; role: string; source_harness: string }[]
    expect(hlRows).toEqual([
      { seq: 1, role: 'user', source_harness: 'claude-code' },
      { seq: 2, role: 'assistant', source_harness: 'claude-code' },
      { seq: 3, role: 'user', source_harness: 'claude-code' },
      { seq: 4, role: 'assistant', source_harness: 'claude-code' },
    ])

    // 4. Turn 3 with user prompt only and NO lastAssistantMessage -> leaves lastTranscriptLine unadvanced
    appendFileSync(
      transcriptPath,
      jsonl([{ type: 'user', message: { role: 'user', content: 'Wait for assistant line before advancing.' } }]),
      'utf8',
    )
    const pendingTurn = await handleLifecycleHookEvent(engine, {
      action: 'ingest_turn',
      sourceHarness: 'claude-code',
      sessionId: 'cc-e2e-1',
      cwd: dir,
      transcriptPath,
      reason: 'stop',
    })
    expect(pendingTurn.enqueued).toBe(false)
    expect(pendingTurn.skippedReason).toBe('no_assistant_response')
    expect(pendingTurn.nextTranscriptLine).toBe(3)
    expect(engine.getSessionState('cc-e2e-1')?.lastTranscriptLine).toBe(3)

    // Now assistant line flushes -> captured atomically with Turn 3's user prompt
    appendFileSync(
      transcriptPath,
      jsonl([{ type: 'assistant', message: { role: 'assistant', content: 'Turn 3 completed cleanly.' } }]),
      'utf8',
    )
    const completedTurn3 = await handleLifecycleHookEvent(engine, {
      action: 'ingest_turn',
      sourceHarness: 'claude-code',
      sessionId: 'cc-e2e-1',
      cwd: dir,
      transcriptPath,
      reason: 'stop',
    })
    expect(completedTurn3.enqueued).toBe(true)
    expect(completedTurn3.nextTranscriptLine).toBe(5)
    expect(engine.turnQueue.getQueueStats().total).toBe(3)

    // 5. When extractor is disabled, ingest_turn skips enqueueing but still advances lastTranscriptLine
    await engine.updateSettings({ extractor: { enabled: false } })
    appendFileSync(
      transcriptPath,
      jsonl([
        { type: 'user', message: { role: 'user', content: 'Turn 4 while extractor disabled' } },
        { type: 'assistant', message: { role: 'assistant', content: 'Reply 4 while extractor disabled' } },
      ]),
      'utf8',
    )
    const skippedExtractor = await handleLifecycleHookEvent(engine, {
      action: 'ingest_turn',
      sourceHarness: 'claude-code',
      sessionId: 'cc-e2e-1',
      cwd: dir,
      transcriptPath,
      reason: 'stop',
    })
    expect(skippedExtractor.enqueued).toBe(false)
    expect(skippedExtractor.skippedReason).toBe('extractor_disabled')
    expect(skippedExtractor.nextTranscriptLine).toBe(7)
    expect(engine.getSessionState('cc-e2e-1')?.lastTranscriptLine).toBe(7)
    expect(engine.turnQueue.getQueueStats().total).toBe(3)
  })

  it('strips paired synthetic memory blocks while preserving unclosed prose/inline mentions across Pi and Claude Code ingest_turn', async () => {
    // 1. Direct unit checks on stripClaudeSyntheticMemoryTags
    expect(
      stripClaudeSyntheticMemoryTags(
        '<magic-memory-baseline>\n<project-memory>Rule 1</project-memory>\n</magic-memory-baseline>\n'
          + '<memory-recall-hint>\n- (memory #1) hint\n</memory-recall-hint>\n'
          + '<memory-updates>\n- [NEW] update\n</memory-updates>\n'
          + 'Remaining body text.',
      ),
    ).toBe('Remaining body text.')

    const inlineReply =
      'Yes -- `<magic-memory-baseline>` is present in context, `<memory-recall-hint>` recalled #2793, and <memory-updates> was checked.'
    expect(stripClaudeSyntheticMemoryTags(inlineReply)).toBe(inlineReply)

    expect(
      stripClaudeSyntheticMemoryTags(
        '<magic-memory-baseline>\nInjected block\n</magic-memory-baseline>\n'
          + 'Confirm whether `<magic-memory-baseline>` and <memory-recall-hint> are visible.',
      ),
    ).toBe('Confirm whether `<magic-memory-baseline>` and <memory-recall-hint> are visible.')

    // 2. Structured ingest_turn (Pi): paired blocks stripped, unclosed prose/inline mentions intact
    const engine = makeEngine()
    engine.upsertProject('p-tag-regression', 'TagRegressionRepo', '/tag-regression')

    const piPrompt =
      '<magic-memory-baseline>\n<user-profile>- [#1] hidden</user-profile>\n</magic-memory-baseline>\n'
      + 'Check whether `<magic-memory-baseline>` and <memory-recall-hint> appeared without truncation.'
    const piReply =
      'Yes -- `<magic-memory-baseline>` is present in the session prompt.\n\n'
      + 'Section 2: <memory-recall-hint> surfaced memory #2793.\n'
      + '<memory-updates>\n- [INTERNAL] should be stripped\n</memory-updates>\n'
      + 'Section 3: tail content after inline mentions remains intact.'

    const piRes = await handleLifecycleHookEvent(engine, {
      action: 'ingest_turn',
      sourceHarness: 'pi',
      sessionId: 'pi-tag-regression-1',
      projectId: 'p-tag-regression',
      eventId: 'pi:tag-regression-1',
      userPrompt: piPrompt,
      assistantResponse: piReply,
    })
    expect(piRes.ok).toBe(true)
    expect(piRes.enqueued).toBe(true)
    expect(piRes.highlightsRecorded).toBe(2)

    const piTurns = engine.turnQueue.getRecentTurns(5, 'p-tag-regression')
    expect(piTurns).toHaveLength(1)
    expect(piTurns[0]!.userPrompt).toBe(
      'Check whether `<magic-memory-baseline>` and <memory-recall-hint> appeared without truncation.',
    )
    expect(piTurns[0]!.userPrompt).not.toContain('hidden')
    expect(piTurns[0]!.assistantResponse).toBe(
      'Yes -- `<magic-memory-baseline>` is present in the session prompt.\n\n'
        + 'Section 2: <memory-recall-hint> surfaced memory #2793.\n\n'
        + 'Section 3: tail content after inline mentions remains intact.',
    )
    expect(piTurns[0]!.assistantResponse).not.toContain('[INTERNAL]')

    const piHighlights = engine.storage.db
      .prepare('SELECT seq, role, content FROM session_highlights WHERE session_id = ? ORDER BY seq ASC')
      .all('pi-tag-regression-1') as { seq: number; role: string; content: string }[]
    expect(piHighlights).toEqual([
      {
        seq: 1,
        role: 'user',
        content: 'Check whether `<magic-memory-baseline>` and <memory-recall-hint> appeared without truncation.',
      },
      {
        seq: 2,
        role: 'assistant',
        content:
          'Yes -- `<magic-memory-baseline>` is present in the session prompt.\n\n'
            + 'Section 2: <memory-recall-hint> surfaced memory #2793.\n\n'
            + 'Section 3: tail content after inline mentions remains intact.',
      },
    ])

    // 3. Claude JSONL ingest_turn (Claude Code): paired blocks stripped, unclosed prose/inline mentions intact
    const dir = makeTempDir('mm-cc-tag-regression-')
    const transcriptPath = join(dir, 'cc-tag-regression.jsonl')
    const ccProj = await engine.resolveAndRegisterProject(dir)

    writeFileSync(
      transcriptPath,
      jsonl([
        {
          type: 'user',
          message: {
            role: 'user',
            content: '<magic-memory-baseline>\n<project-memory>Pure injected baseline</project-memory>\n</magic-memory-baseline>',
          },
        },
        {
          type: 'user',
          message: {
            role: 'user',
            content: [
              {
                type: 'text',
                text:
                  '<memory-recall-hint>\n- (memory #9) old paired hint\n</memory-recall-hint>\n'
                  + 'Report whether `<magic-memory-baseline>` and <memory-recall-hint> are present in sections 1-3.',
              },
            ],
          },
        },
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'text',
                text:
                  'Section 1: Yes -- `<magic-memory-baseline>` is present in the injected context.\n'
                  + 'Section 2: `<memory-recall-hint>` delivered #193 and #2793.\n'
                  + '<memory-updates>internal paired update</memory-updates>\n'
                  + 'Section 3: All trailing sections are preserved completely intact.',
              },
            ],
          },
        },
      ]),
      'utf8',
    )

    const ccRes = await handleLifecycleHookEvent(engine, {
      action: 'ingest_turn',
      sourceHarness: 'claude-code',
      sessionId: 'cc-tag-regression-1',
      cwd: dir,
      transcriptPath,
      reason: 'stop',
    })
    expect(ccRes.ok).toBe(true)
    expect(ccRes.enqueued).toBe(true)
    expect(ccRes.highlightsRecorded).toBe(2)
    expect(ccRes.nextTranscriptLine).toBe(3)

    const ccTurns = engine.turnQueue.getRecentTurns(5, ccProj.projectId)
    expect(ccTurns).toHaveLength(1)
    expect(ccTurns[0]!.userPrompt).toBe(
      'Report whether `<magic-memory-baseline>` and <memory-recall-hint> are present in sections 1-3.',
    )
    expect(ccTurns[0]!.userPrompt).not.toContain('Pure injected baseline')
    expect(ccTurns[0]!.userPrompt).not.toContain('old paired hint')
    expect(ccTurns[0]!.assistantResponse).toBe(
      'Section 1: Yes -- `<magic-memory-baseline>` is present in the injected context.\n'
        + 'Section 2: `<memory-recall-hint>` delivered #193 and #2793.\n\n'
        + 'Section 3: All trailing sections are preserved completely intact.',
    )
    expect(ccTurns[0]!.assistantResponse).not.toContain('internal paired update')

    const ccHighlights = engine.storage.db
      .prepare('SELECT seq, role, content FROM session_highlights WHERE session_id = ? ORDER BY seq ASC')
      .all('cc-tag-regression-1') as { seq: number; role: string; content: string }[]
    expect(ccHighlights).toEqual([
      {
        seq: 2,
        role: 'user',
        content: 'Report whether `<magic-memory-baseline>` and <memory-recall-hint> are present in sections 1-3.',
      },
      {
        seq: 3,
        role: 'assistant',
        content:
          'Section 1: Yes -- `<magic-memory-baseline>` is present in the injected context.\n'
            + 'Section 2: `<memory-recall-hint>` delivered #193 and #2793.\n\n'
            + 'Section 3: All trailing sections are preserved completely intact.',
      },
    ])
  })
})
