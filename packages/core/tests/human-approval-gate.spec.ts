import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { DreamerScheduler } from '../src/background/dreamer.js'
import { evaluateClaimSafety } from '../src/background/dreamer-tasks.js'
import {
  EXTRACTOR_SYSTEM_PROMPT,
  isNoisyExtractedFact,
  MAX_AUTO_EXTRACTED_FACT_CHARS,
  SessionExtractor,
} from '../src/background/extractor.js'
import { INTERNAL_CONFIG } from '../src/config.js'
import { MemoryEngine } from '../src/engine/memory-engine.js'
import {
  detectPollutingMemoryPattern,
  getMemoryMaxCharsForCategory,
  hasMultiTopicBundlePattern,
  HUMAN_REJECTION_COSINE_THRESHOLD,
  HUMAN_REJECTION_NGRAM_THRESHOLD,
  HUMAN_REJECTION_TOKEN_THRESHOLD,
  matchHumanRejectionSuppression,
  RULE_MEMORY_MAX_CHARS,
  TOPOLOGY_MEMORY_MAX_CHARS,
  validateMemoryLength,
} from '../src/engine/memory-policy.js'
import { dispatchMagicMemoryAction } from '../src/engine/rpc-dispatcher.js'
import type { AuxiliaryLlmAdapter, AuxiliaryLlmCompleteRequest } from '../src/llm/adapter.js'
import { resolveStructuredLogPath } from '../src/logging.js'
import {
  isBaselineEligibleMemory,
  renderAutoSearchHint,
  renderBaselinePayload,
  STATIC_MEMORY_SYSTEM_PROMPT,
} from '../src/prompt/builder.js'
import type { FetchLike } from '../src/search/embedding.js'
import { approvalStateWeight } from '../src/search/unified-search.js'
import {
  GLOBAL_PROJECT_ID,
  type BaselinePreviewResponse,
  type MagicMemoryOverview,
  type MemoryRecord,
  type RejectionSuppressionRecord,
  type ReviewQueueResponse,
} from '../src/shared/types.js'
import { LATEST_SUPPORTED_VERSION, SchemaFenceError } from '../src/storage/migrations.js'
import {
  CTX_MEMORY_TOOL_DESCRIPTION,
  executeCtxMemory,
  executeCtxSearch,
  executeCtxStatus,
} from '../src/tools/memory-tools.js'

const tempDirs: string[] = []
const engines: MemoryEngine[] = []

function makeTempDir(prefix = 'mm-v7-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function trackEngine(engine: MemoryEngine): MemoryEngine {
  engines.push(engine)
  return engine
}

function makeMockLlm(
  responder: (req: AuxiliaryLlmCompleteRequest) => string,
  captured?: AuxiliaryLlmCompleteRequest[],
): AuxiliaryLlmAdapter {
  return {
    listAvailableModels: async () => [{ provider: 'mock', providerName: 'Mock', id: 'test-model', name: 'Test' }],
    resolveRoute: async () => ({ provider: 'mock', model: 'test-model' }),
    complete: async req => {
      captured?.push(req)
      return { ok: true, text: responder(req), route: req.route }
    },
  }
}

function createPopulatedV6Db(dbPath: string): void {
  const raw = new DatabaseSync(dbPath)
  const now = Date.now() - 60_000
  raw.exec(`
    CREATE TABLE schema_meta (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), version INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE projects (project_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, canonical_root TEXT NOT NULL, last_active_at INTEGER NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, category TEXT NOT NULL,
      content TEXT NOT NULL, content_hash TEXT NOT NULL, search_tokens TEXT NOT NULL,
      importance INTEGER NOT NULL DEFAULT 50, scope TEXT NOT NULL DEFAULT 'project',
      status TEXT NOT NULL DEFAULT 'active', source_kind TEXT NOT NULL DEFAULT 'agent',
      source_session_id TEXT, source_harness TEXT NOT NULL DEFAULT 'dsh',
      backing_files_json TEXT NOT NULL DEFAULT '[]', mapping_origin TEXT NOT NULL DEFAULT 'unmapped',
      verification_state TEXT NOT NULL DEFAULT 'unverified', last_verified_at INTEGER,
      retrieval_count INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
      superseded_by_id INTEGER, conflict_with_id INTEGER, conflict_reason TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE memory_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, memory_id INTEGER NOT NULL, project_id TEXT NOT NULL,
      version INTEGER NOT NULL, op TEXT NOT NULL, prev_content TEXT, next_content TEXT,
      prev_category TEXT, next_category TEXT, prev_importance INTEGER, next_importance INTEGER,
      prev_pinned INTEGER, next_pinned INTEGER, prev_status TEXT, next_status TEXT,
      actor_kind TEXT NOT NULL DEFAULT 'agent', actor_harness TEXT NOT NULL DEFAULT 'unknown',
      actor_model TEXT, session_id TEXT, dream_run_id INTEGER, source_ids_json TEXT NOT NULL DEFAULT '[]',
      reason TEXT, created_at INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE memory_fts USING fts5(search_tokens, category UNINDEXED, project_id UNINDEXED, tokenize = 'unicode61');
    CREATE TABLE session_episodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, project_id TEXT NOT NULL,
      source_harness TEXT NOT NULL DEFAULT 'dsh', status TEXT NOT NULL DEFAULT 'active',
      start_seq INTEGER NOT NULL, end_seq INTEGER NOT NULL, episode_type TEXT NOT NULL DEFAULT 'work',
      importance INTEGER NOT NULL DEFAULT 50, title TEXT NOT NULL, summary TEXT NOT NULL,
      key_decisions_json TEXT NOT NULL DEFAULT '[]', search_tokens TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE episode_fts USING fts5(search_tokens, project_id UNINDEXED, tokenize = 'unicode61');
    CREATE TABLE session_highlights (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, project_id TEXT NOT NULL,
      source_harness TEXT NOT NULL DEFAULT 'dsh', seq INTEGER NOT NULL, role TEXT NOT NULL,
      content TEXT NOT NULL, search_tokens TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(session_id, seq)
    );
    CREATE VIRTUAL TABLE session_highlights_fts USING fts5(search_tokens, project_id UNINDEXED, tokenize = 'unicode61');
    CREATE TABLE memory_embeddings (
      target_kind TEXT NOT NULL, target_id INTEGER NOT NULL, provider_model TEXT NOT NULL,
      content_hash TEXT NOT NULL, dims INTEGER NOT NULL, vector_blob BLOB NOT NULL,
      updated_at INTEGER NOT NULL, PRIMARY KEY (target_kind, target_id)
    );
    CREATE TABLE vector_index_jobs (
      target_kind TEXT NOT NULL, target_id INTEGER NOT NULL, op TEXT NOT NULL DEFAULT 'upsert',
      content_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL, last_error TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY (target_kind, target_id)
    );
    CREATE TABLE session_memory_state (
      session_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, source_harness TEXT NOT NULL DEFAULT 'dsh',
      is_subagent INTEGER NOT NULL DEFAULT 0, baseline_injected_at INTEGER, baseline_max_memory_id INTEGER NOT NULL DEFAULT 0,
      injected_memory_ids_json TEXT NOT NULL DEFAULT '[]', hinted_keys_json TEXT NOT NULL DEFAULT '[]',
      last_compaction_seq INTEGER NOT NULL DEFAULT -1, last_extracted_seq INTEGER NOT NULL DEFAULT -1,
      last_user_input_hash TEXT, last_transcript_line INTEGER NOT NULL DEFAULT 0,
      total_steps INTEGER NOT NULL DEFAULT 0, defer_steps INTEGER NOT NULL DEFAULT 0,
      reanchor_count INTEGER NOT NULL DEFAULT 0, auto_search_hits INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE turn_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT, content_hash TEXT NOT NULL UNIQUE, source_harness TEXT NOT NULL,
      project_id TEXT NOT NULL, session_id TEXT NOT NULL, event_id TEXT, user_prompt TEXT NOT NULL,
      assistant_response TEXT NOT NULL, tool_summary TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending',
      batch_id TEXT, lease_token TEXT, lease_expires_at INTEGER, attempt_count INTEGER NOT NULL DEFAULT 0,
      error TEXT, extracted_summary TEXT, created_at INTEGER NOT NULL, processed_at INTEGER
    );
    CREATE TABLE leases (lease_key TEXT PRIMARY KEY, owner_id TEXT NOT NULL, owner_pid INTEGER NOT NULL, expires_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL);
    CREATE TABLE dream_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, task_name TEXT NOT NULL,
      status TEXT NOT NULL, trigger TEXT NOT NULL, summary TEXT NOT NULL,
      items_processed INTEGER NOT NULL DEFAULT 0, mutations_applied INTEGER NOT NULL DEFAULT 0,
      model_used TEXT, failure_class TEXT, error_message TEXT, duration_ms INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER NOT NULL, finished_at INTEGER NOT NULL
    );
    CREATE TABLE dream_task_schedule (
      project_id TEXT NOT NULL, task_name TEXT NOT NULL, last_run_at INTEGER, next_due_at INTEGER,
      consecutive_failures INTEGER NOT NULL DEFAULT 0, last_status TEXT NOT NULL DEFAULT 'never',
      last_error TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (project_id, task_name)
    );
    CREATE TABLE plugin_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE db_runtime_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE memory_tombstones (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, category TEXT NOT NULL,
      content_hash TEXT NOT NULL, content_preview TEXT NOT NULL, reason TEXT,
      created_at INTEGER NOT NULL, UNIQUE(project_id, category, content_hash)
    );
  `)
  raw.prepare('INSERT INTO schema_meta (singleton, version, updated_at) VALUES (1, 6, ?)').run(now)
  raw.prepare("INSERT INTO db_runtime_meta (key, value, updated_at) VALUES ('data_revision', '5', ?), ('db_epoch', 'v6-epoch-1', ?)").run(now, now)
  raw.prepare('INSERT INTO projects (project_id, display_name, canonical_root, last_active_at, created_at) VALUES (?, ?, ?, ?, ?)').run(
    GLOBAL_PROJECT_ID, 'Global User Profile', '', now, now,
  )
  raw.prepare('INSERT INTO projects (project_id, display_name, canonical_root, last_active_at, created_at) VALUES (?, ?, ?, ?, ?)').run(
    'git:v6repo', 'V6Repo', '/v6repo', now, now,
  )
  const insMem = raw.prepare(
    `INSERT INTO memories (project_id, category, content, content_hash, search_tokens, importance, scope, status, source_kind, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  insMem.run('git:v6repo', 'PROJECT_RULES', 'Active v6 rule preserved as baseline.', 'h1', 'active rule preserved', 85, 'project', 'active', 'agent', now, now)
  insMem.run('git:v6repo', 'CONSTRAINTS', 'Archived v6 constraint stays pending.', 'h2', 'archived constraint', 75, 'project', 'archived', 'agent', now, now)
  insMem.run('git:v6repo', 'ARCHITECTURE', 'Superseded v6 architecture stays pending.', 'h3', 'superseded arch', 80, 'project', 'superseded', 'extractor', now, now)
  raw.prepare("INSERT INTO memory_fts (rowid, search_tokens, category, project_id) VALUES (1, 'active rule preserved', 'PROJECT_RULES', 'git:v6repo')").run()
  raw.prepare(
    'INSERT INTO memory_tombstones (project_id, category, content_hash, content_preview, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('git:v6repo', 'CONSTRAINTS', 'h2', 'Archived v6 constraint stays pending.', 'legacy archive', now)
  raw.close()
}

afterEach(() => {
  while (engines.length > 0) {
    try { engines.pop()!.dispose() } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('Schema v6 -> v7 migration and backfill', () => {
  it('migrates v6 to v7 atomically, backfills active memories as approved/migration, and enforces SchemaFenceError on v8', () => {
    const dir = makeTempDir('mm-v6-v7-')
    const dbPath = join(dir, 'memory.db')
    createPopulatedV6Db(dbPath)

    const engine = trackEngine(new MemoryEngine({ dbPath }))
    expect(LATEST_SUPPORTED_VERSION).toBe(7)
    expect(engine.storage.schemaVersion).toBe(7)
    expect(engine.storage.getCurrentSchemaVersion()).toBe(7)

    const indexes = engine.storage.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all()
      .map(r => String(r['name']))
    expect(indexes).toContain('idx_memories_approval')
    expect(indexes).toContain('idx_memories_proposal')
    expect(indexes).toContain('idx_memory_tombstones_rejection')

    const activeMem = engine.getMemory(1)!
    expect(activeMem.status).toBe('active')
    expect(activeMem.approvalState).toBe('approved')
    expect(activeMem.approvedBy).toBe('migration')
    expect(activeMem.approvedAt).toBeGreaterThan(0)
    expect(activeMem.proposalOp).toBeNull()
    expect(isBaselineEligibleMemory(activeMem)).toBe(true)

    const archivedMem = engine.getMemory(2)!
    expect(archivedMem.status).toBe('archived')
    expect(archivedMem.approvalState).toBe('pending')
    expect(archivedMem.approvedBy).toBeNull()
    expect(archivedMem.approvedAt).toBeNull()

    const supersededMem = engine.getMemory(3)!
    expect(supersededMem.status).toBe('superseded')
    expect(supersededMem.approvalState).toBe('pending')
    expect(supersededMem.approvedBy).toBeNull()

    const tombstones = engine.listTombstones('git:v6repo')
    expect(tombstones).toHaveLength(1)
    expect(tombstones[0]!.rejectionKind).toBe('archive')

    // Future v8 schema fence check
    engine.storage.db.prepare('UPDATE schema_meta SET version = 8 WHERE singleton = 1').run()
    engine.dispose()
    expect(() => new MemoryEngine({ dbPath })).toThrow(SchemaFenceError)
  })
})

describe('Centralized memory policy (280/400 caps, anti-bundling, anti-pollution, prompts)', () => {
  it('enforces 280/400 per-category hard caps across store, extractor, and ctx_memory', async () => {
    expect(RULE_MEMORY_MAX_CHARS).toBe(280)
    expect(TOPOLOGY_MEMORY_MAX_CHARS).toBe(400)
    expect(INTERNAL_CONFIG.maxMemoryChars).toBe(400)
    expect(MAX_AUTO_EXTRACTED_FACT_CHARS).toBe(400)
    expect(getMemoryMaxCharsForCategory('USER_PROFILE')).toBe(280)
    expect(getMemoryMaxCharsForCategory('PROJECT_RULES')).toBe(280)
    expect(getMemoryMaxCharsForCategory('CONSTRAINTS')).toBe(280)
    expect(getMemoryMaxCharsForCategory('NAMING')).toBe(280)
    expect(getMemoryMaxCharsForCategory('ARCHITECTURE')).toBe(400)
    expect(getMemoryMaxCharsForCategory('CONFIG_VALUES')).toBe(400)

    expect(validateMemoryLength('a'.repeat(280), 'PROJECT_RULES').ok).toBe(true)
    expect(validateMemoryLength('a'.repeat(281), 'PROJECT_RULES').ok).toBe(false)
    expect(validateMemoryLength('a'.repeat(400), 'ARCHITECTURE').ok).toBe(true)
    expect(validateMemoryLength('a'.repeat(401), 'ARCHITECTURE').ok).toBe(false)
    expect(isNoisyExtractedFact('a'.repeat(281), 'PROJECT_RULES')).toBe(true)
    expect(isNoisyExtractedFact('a'.repeat(350), 'ARCHITECTURE')).toBe(false)
    expect(isNoisyExtractedFact('a'.repeat(401), 'ARCHITECTURE')).toBe(true)

    const engine = trackEngine(new MemoryEngine({ dbPath: ':memory:' }))
    const pid = 'proj-caps'
    engine.upsertProject(pid, 'CapsRepo', '/caps')

    const arch350 = `Service topology: ${'module-alpha connects to module-beta via loopback socket; '.repeat(7)}end.`.slice(0, 350)
    const archMem = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: arch350,
      sourceKind: 'user',
    }).memory
    expect(archMem.content.length).toBe(350)

    // Re-categorizing a 350-char ARCHITECTURE memory into PROJECT_RULES (cap 280) must fail
    expect(() => engine.updateMemory({
      id: archMem.id,
      projectId: pid,
      category: 'PROJECT_RULES',
      actor: { actorKind: 'user', actorHarness: 'cli' },
    })).toThrow(/280/)

    const overRuleRes = await executeCtxMemory(engine, {
      action: 'write',
      project_id: pid,
      category: 'CONSTRAINTS',
      content: 'x'.repeat(281),
      force: true,
    })
    expect(overRuleRes.ok).toBe(false)
    expect(overRuleRes.text).toContain('280')
  })

  it('rejects multi-topic bundled essays and polluting patterns on AI writes while preserving valid engineering rules', async () => {
    expect(hasMultiTopicBundlePattern('Rules: (1) use pnpm; (2) run vitest; (3) keep pure ASCII.')).toBe(true)
    expect(hasMultiTopicBundlePattern('\uff081\uff09\u4f7f\u7528pnpm\uff082\uff09\u8fd0\u884cvitest\uff083\uff09\u7981\u6b62\u4e2d\u6587')).toBe(true)
    expect(hasMultiTopicBundlePattern('\u2460 first rule here \u2461 second rule here \u2462 third rule here')).toBe(true)
    expect(hasMultiTopicBundlePattern('1. First rule item;\n2. Second rule item;\n3. Third rule item.')).toBe(true)
    // Legitimate short two-mode sentence and semver should pass
    expect(hasMultiTopicBundlePattern('Daemon supports (1) stdio MCP and (2) loopback HTTP on v1.2.3.')).toBe(false)

    expect(detectPollutingMemoryPattern('Batch eval scorecard: 12 PASS / 2 MINOR / 1 FAIL on prompt v4.').kind).toBe('batch_scorecard')
    expect(detectPollutingMemoryPattern('Use detail_slider_v2.safetensors at weight 0.65 for portrait lighting.').kind).toBe('lora_recipe')
    expect(detectPollutingMemoryPattern('Apply <lora:cinematic_light:0.75> for warm tones.').kind).toBe('lora_recipe')
    expect(detectPollutingMemoryPattern('CI workflow run ID is 9988776655 for release check.').kind).toBe('ephemeral_runtime')
    expect(detectPollutingMemoryPattern('Legacy sync daemon has been completely removed from the codebase.').kind).toBe('obsolete_tombstone')
    expect(detectPollutingMemoryPattern('\u65e7\u7248\u540c\u6b65\u670d\u52a1\u5df2\u5f7b\u5e95\u79fb\u9664\u3002').kind).toBe('obsolete_tombstone')
    // Normal engineering constraint must not be false-flagged
    expect(detectPollutingMemoryPattern('Always run pnpm run build before pnpm run typecheck in workspace packages.').matched).toBe(false)

    const engine = trackEngine(new MemoryEngine({ dbPath: ':memory:' }))
    const pid = 'proj-policy'
    engine.upsertProject(pid, 'PolicyRepo', '/policy')

    for (const badContent of [
      'Rules: (1) use node:sqlite; (2) enforce WAL; (3) never touch live DB.',
      'QA batch scorecard: 10 PASS, 2 MINOR, 1 FAIL.',
      'Portrait LoRA recipe: anime_detail.safetensors at 0.7 strength.',
      'Legacy telemetry module has been completely removed from the repository.',
    ]) {
      const res = await executeCtxMemory(engine, {
        action: 'write',
        project_id: pid,
        category: 'PROJECT_RULES',
        content: badContent,
        force: true,
      })
      expect(res.ok, `Expected rejection for: ${badContent}`).toBe(false)
    }

    // Prompt contracts explicitly enforce atomic length caps, anti-bundling, and anti-pollution
    for (const promptText of [STATIC_MEMORY_SYSTEM_PROMPT, EXTRACTOR_SYSTEM_PROMPT, CTX_MEMORY_TOOL_DESCRIPTION]) {
      expect(promptText).toContain('280')
      expect(promptText).toContain('400')
      expect(promptText).toContain('(1)')
      expect(promptText).toContain('LoRA')
    }
  })
})

describe('Approval lifecycle, approved protection, and Dreamer proposals', () => {
  it('sets initial approvalState by sourceKind, resets approved->pending on agent edit, and hard-blocks automated direct mutations', () => {
    const engine = trackEngine(new MemoryEngine({ dbPath: ':memory:' }))
    const pid = 'proj-lifecycle'
    engine.upsertProject(pid, 'LifecycleRepo', '/lifecycle')

    const userMem = engine.writeMemory({
      projectId: pid,
      category: 'PROJECT_RULES',
      content: 'Always isolate test runs using temporary profile directories.',
      sourceKind: 'user',
    }).memory
    expect(userMem.approvalState).toBe('approved')
    expect(userMem.approvedBy).toBe('user')

    const agentMem = engine.writeMemory({
      projectId: pid,
      category: 'PROJECT_RULES',
      content: 'Use Vitest run mode so CI workers exit cleanly.',
      sourceKind: 'agent',
    }).memory
    expect(agentMem.approvalState).toBe('pending')
    expect(agentMem.approvedBy).toBeNull()

    const extMem = engine.writeMemory({
      projectId: pid,
      category: 'CONSTRAINTS',
      content: 'Keep daemon bound strictly to 127.0.0.1 loopback.',
      sourceKind: 'extractor',
    }).memory
    expect(extMem.approvalState).toBe('pending')

    // Hard-block dreamer and extractor direct mutations on human-approved memory
    for (const actorKind of ['dreamer', 'extractor'] as const) {
      expect(() => engine.updateMemory({
        id: userMem.id,
        projectId: pid,
        content: 'Automated overwrite attempt on approved rule.',
        actor: { actorKind, actorHarness: 'agy' },
      })).toThrow(/Refused direct/i)

      expect(() => engine.archiveMemory(userMem.id, pid, 'auto archive', false, {
        actorKind,
        actorHarness: 'agy',
      })).toThrow(/Refused direct/i)

      expect(() => engine.mergeMemories({
        projectId: pid,
        targetId: userMem.id,
        sourceIds: [agentMem.id],
        mergedContent: 'Automated merge targeting approved rule.',
        actor: { actorKind, actorHarness: 'agy' },
      })).toThrow(/Refused direct/i)

      expect(() => engine.mergeMemories({
        projectId: pid,
        targetId: agentMem.id,
        sourceIds: [userMem.id],
        mergedContent: 'Automated merge superseding approved source rule.',
        actor: { actorKind, actorHarness: 'agy' },
      })).toThrow(/Refused direct/i)

      expect(engine.supersedeMemory(userMem.id, agentMem.id, 'auto supersede', {
        actorKind,
        actorHarness: 'agy',
      })).toBeNull()
    }

    // evaluateClaimSafety also blocks approved targets and approved merge sources
    expect(evaluateClaimSafety(userMem, { action: 'update', newContent: 'New rule text here.' }).allowed).toBe(false)
    expect(evaluateClaimSafety(userMem, { action: 'archive' }).allowed).toBe(false)
    expect(evaluateClaimSafety(agentMem, {
      action: 'merge',
      sources: [userMem],
      mergedContent: 'Merged rule text here.',
    }).allowed).toBe(false)

    // AI actors cannot invoke human-only review operations
    expect(() => engine.approveMemories([agentMem.id], { actorKind: 'agent', actorHarness: 'agy' })).toThrow(/Human-only/i)
    expect(() => engine.demoteMemories([agentMem.id], { actorKind: 'dreamer', actorHarness: 'agy' })).toThrow(/Human-only/i)
    expect(() => engine.rejectMemories([agentMem.id], 'nope', { actorKind: 'extractor', actorHarness: 'agy' })).toThrow(/Human-only/i)

    // Agent editing content of an approved memory resets it to pending for re-review
    const agentEdited = engine.updateMemory({
      id: userMem.id,
      projectId: pid,
      content: 'Always isolate every test run using mkdtemp profile directories.',
      actor: { actorKind: 'agent', actorHarness: 'agy' },
    })
    expect(agentEdited.approvalState).toBe('pending')
    expect(agentEdited.approvedAt).toBeNull()
    expect(agentEdited.approvedBy).toBeNull()

    // User editing restores approved state and clears any pending proposal
    const userEdited = engine.updateMemory({
      id: userMem.id,
      projectId: pid,
      content: 'Always isolate every test run using temporary --profile directories.',
      actor: { actorKind: 'user', actorHarness: 'agy' },
    })
    expect(userEdited.approvalState).toBe('approved')
    expect(userEdited.approvedBy).toBe('user')
  })

  it('converts Dreamer curate and audit updates/archives on approved memories into non-destructive proposals', async () => {
    const captured: AuxiliaryLlmCompleteRequest[] = []
    let mode: 'curate' | 'audit' = 'curate'
    const engine = trackEngine(new MemoryEngine(
      { dbPath: ':memory:' },
      {
        defaultHarness: 'agy',
        llmAdapter: makeMockLlm(req => {
          if (mode === 'curate') {
            return [
              '<curate>',
              '  <update id="1" consolidation="false">Run pnpm build before typecheck so emitted .d.ts files stay synced.</update>',
              '  <archive id="2">Replaced by newer convention</archive>',
              '</curate>',
            ].join('\n')
          }
          return [
            '<audit>',
            '  <verdict id="1" action="update">Audit tightened rule: always run pnpm build before typecheck.</verdict>',
            '  <verdict id="2" action="archive">Obsolete rule detected during audit</verdict>',
            '</audit>',
          ].join('\n')
        }, captured),
      },
    ))
    const pid = 'proj-proposals'
    engine.upsertProject(pid, 'ProposalRepo', '/proposals')

    const m1 = engine.writeMemory({
      projectId: pid,
      category: 'CONSTRAINTS',
      content: 'Run pnpm build before running pnpm typecheck across workspace packages.',
      sourceKind: 'user',
    }).memory
    const m2 = engine.writeMemory({
      projectId: pid,
      category: 'CONSTRAINTS',
      content: 'Keep native C hook client dependency-free using POSIX syscalls only.',
      sourceKind: 'user',
    }).memory

    const dreamer = new DreamerScheduler(engine)
    const curateRuns = await dreamer.runManual(pid, 'curate')
    expect(curateRuns[0]!.status).toBe('success')

    // Live approved content & status remain intact while proposals are attached
    const m1AfterCurate = engine.getMemory(m1.id)!
    expect(m1AfterCurate.content).toBe(m1.content)
    expect(m1AfterCurate.approvalState).toBe('approved')
    expect(m1AfterCurate.proposalOp).toBe('update')
    expect(m1AfterCurate.proposalContent).toContain('emitted .d.ts')
    expect(m1AfterCurate.proposalReason).toBeTruthy()
    expect(m1AfterCurate.proposalAt).toBeGreaterThan(0)

    const m2AfterCurate = engine.getMemory(m2.id)!
    expect(m2AfterCurate.status).toBe('active')
    expect(m2AfterCurate.approvalState).toBe('approved')
    expect(m2AfterCurate.proposalOp).toBe('archive')
    expect(m2AfterCurate.proposalReason).toContain('Replaced by newer convention')

    // Accept update proposal and dismiss archive proposal
    const accepted = engine.acceptMemoryProposal(m1.id, { actorKind: 'user', actorHarness: 'agy' })
    expect(accepted.content).toContain('emitted .d.ts')
    expect(accepted.approvalState).toBe('approved')
    expect(accepted.proposalOp).toBeNull()
    expect(engine.listMemoryRevisions(m1.id).map(r => r.op)).toContain('propose')
    expect(engine.listMemoryRevisions(m1.id).map(r => r.op)).toContain('accept_proposal')

    const dismissed = engine.dismissMemoryProposal(m2.id, { actorKind: 'user', actorHarness: 'agy' })
    expect(dismissed.status).toBe('active')
    expect(dismissed.proposalOp).toBeNull()
    expect(engine.listMemoryRevisions(m2.id).map(r => r.op)).toContain('dismiss_proposal')

    // Deep audit also creates proposals instead of overwriting/archiving approved memories
    mode = 'audit'
    const auditRuns = await dreamer.runManual(pid, 'audit')
    expect(auditRuns[0]!.status).toBe('success')
    const m1AfterAudit = engine.getMemory(m1.id)!
    expect(m1AfterAudit.content).toBe(accepted.content)
    expect(m1AfterAudit.proposalOp).toBe('update')
    expect(m1AfterAudit.proposalContent).toContain('Audit tightened rule')
    expect(m1AfterAudit.lastVerifiedAt).toBeGreaterThanOrEqual(m1AfterAudit.updatedAt)

    const m2AfterAudit = engine.getMemory(m2.id)!
    expect(m2AfterAudit.status).toBe('active')
    expect(m2AfterAudit.proposalOp).toBe('archive')
    const acceptedArchive = engine.acceptMemoryProposal(m2.id, { actorKind: 'user', actorHarness: 'agy' })
    expect(acceptedArchive.status).toBe('archived')
    expect(acceptedArchive.proposalOp).toBeNull()

    // Dreamer merge exceeding 280/400 hard cap or touching approved memories is guarded cleanly
    const p1 = engine.writeMemory({
      projectId: pid,
      category: 'PROJECT_RULES',
      content: 'Pending rule alpha for merge cap verification.',
      sourceKind: 'agent',
    }).memory
    const p2 = engine.writeMemory({
      projectId: pid,
      category: 'PROJECT_RULES',
      content: 'Pending rule beta for merge cap verification.',
      sourceKind: 'agent',
    }).memory
    expect(evaluateClaimSafety(p1, {
      action: 'merge',
      sources: [p2],
      mergedContent: 'x'.repeat(281),
    }).allowed).toBe(false)
    expect(evaluateClaimSafety(p1, {
      action: 'merge',
      sources: [p2],
      mergedContent: 'Rules: (1) alpha rule; (2) beta rule; (3) gamma rule.',
    }).allowed).toBe(false)
  })
})

describe('Semantic anti-resurrection on human reject', () => {
  it('blocks exact, ngram, token, and semantic embedding resurrections on agent writes and extractor runs until suppression is removed', async () => {
    // Mock OpenAI-compatible embedding endpoint returning aligned vectors for semantically similar phrases
    const mockFetch: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { input?: string[] }
      const inputs = body.input ?? []
      const data = inputs.map((text, index) => {
        const lower = text.toLowerCase()
        const isVerboseLogTopic =
          lower.includes('debug trace') || lower.includes('verbose logging') || lower.includes('diagnostic telemetry')
        return {
          index,
          embedding: isVerboseLogTopic ? [0.98, 0.14, 0.05, 0.02] : [0.05, 0.02, 0.99, 0.01],
        }
      })
      return {
        ok: true,
        status: 200,
        json: async () => ({ data }),
        text: async () => JSON.stringify({ data }),
      }
    }

    const capturedExtractorReqs: AuxiliaryLlmCompleteRequest[] = []
    const engine = trackEngine(new MemoryEngine(
      {
        dbPath: ':memory:',
        embedding: {
          provider: 'openai-compatible',
          endpoint: 'http://127.0.0.1:9999/v1',
          model: 'mock-embed',
        },
      },
      {
        fetchImpl: mockFetch,
        defaultHarness: 'agy',
        llmAdapter: makeMockLlm(
          () => [
            '<extract>',
            '  <episode type="work" importance="60">',
            '    <title>Logging discussion</title>',
            '    <summary>Discussed enabling diagnostic telemetry logs in production.</summary>',
            '  </episode>',
            '  <facts>',
            '    <fact category="CONFIG_VALUES" importance="60">Turn on full diagnostic telemetry output in production servers.</fact>',
            '  </facts>',
            '</extract>',
          ].join('\n'),
          capturedExtractorReqs,
        ),
      },
    ))
    const pid = 'proj-suppress'
    engine.upsertProject(pid, 'SuppressRepo', '/suppress')

    // 1. Seed regular archived memory AND a human-rejected memory with stored embedding vector
    const regularArchived = engine.writeMemory({
      projectId: pid,
      category: 'CONFIG_VALUES',
      content: 'Old staging port was 8081 before reverse proxy migration.',
      sourceKind: 'agent',
    }).memory
    engine.archiveMemory(regularArchived.id, pid, 'regular archive', false, { actorKind: 'user', actorHarness: 'agy' })

    const target = engine.writeMemory({
      projectId: pid,
      category: 'PROJECT_RULES',
      content: 'Always enable verbose logging in production API workers.',
      sourceKind: 'agent',
    }).memory
    await engine.flushPendingEmbeddings()
    expect(engine.embeddings.loadEmbeddingsByIds('memory', [target.id]).size).toBe(1)

    const rejected = engine.rejectMemories(
      [target.id],
      'Verbose production logs leak PII and bloat disk.',
      { actorKind: 'user', actorHarness: 'agy' },
    )
    expect(rejected[0]!.status).toBe('archived')
    expect(engine.listMemoryRevisions(target.id)[0]!.op).toBe('reject')

    const suppressions = engine.listRejectionSuppressions(pid)
    expect(suppressions).toHaveLength(1)
    expect(suppressions[0]!.rejectionKind).toBe('human_reject')
    expect(suppressions[0]!.hasEmbedding).toBe(true)
    expect(suppressions[0]!.reason).toContain('leak PII')

    // 2. Unit-check pure matcher thresholds
    expect(HUMAN_REJECTION_NGRAM_THRESHOLD).toBe(0.48)
    expect(HUMAN_REJECTION_TOKEN_THRESHOLD).toBe(0.55)
    expect(HUMAN_REJECTION_COSINE_THRESHOLD).toBe(0.82)
    expect(matchHumanRejectionSuppression({ content: 'unrelated rule about rust clippy' }, [])).toBeNull()

    // 3. Agent writes blocked across exact, ngram/token paraphrase, AND semantic embedding cosine >= 0.82 (even with force=true)
    const exactAttempt = await executeCtxMemory(engine, {
      action: 'write',
      project_id: pid,
      category: 'PROJECT_RULES',
      content: 'Always enable verbose logging in production API workers.',
      force: true,
    })
    expect(exactAttempt.ok).toBe(false)
    expect(exactAttempt.text).toContain('leak PII')

    const rephrasedAttempt = await executeCtxMemory(engine, {
      action: 'write',
      project_id: pid,
      category: 'CONSTRAINTS',
      content: 'In production API workers, always enable verbose logging!',
      force: true,
    })
    expect(rephrasedAttempt.ok).toBe(false)
    expect(rephrasedAttempt.text).toContain('human-rejected suppression')

    const semanticAttempt = await executeCtxMemory(engine, {
      action: 'write',
      project_id: pid,
      category: 'CONFIG_VALUES',
      content: 'Activate full debug trace output across live server fleet.',
      force: true,
    })
    expect(semanticAttempt.ok).toBe(false)
    expect(semanticAttempt.data['matchKind']).toBe('semantic')

    // 4. SessionExtractor prioritizes human_reject in <rejected_memories> and silently suppresses semantic resurrection
    const extractor = new SessionExtractor(engine)
    const extRes = await extractor.extractTranscript({
      sessionId: 'sess-suppress-1',
      projectId: pid,
      force: true,
      entries: [
        { seq: 1, role: 'user', text: 'Should we enable full diagnostic telemetry output in production?' },
        { seq: 2, role: 'assistant', text: 'Configured full diagnostic telemetry output for testing.' },
      ],
    })
    expect(extRes.status).toBe('extracted')
    expect(extRes.factsPromoted).toBe(0)
    expect(extRes.factsDeduplicated).toBeGreaterThanOrEqual(1)
    expect(capturedExtractorReqs).toHaveLength(1)
    const promptSent = capturedExtractorReqs[0]!.userPrompt
    expect(promptSent).toContain('<rejected_memories>')
    expect(promptSent).toContain('[human_reject]')
    expect(promptSent.indexOf('[human_reject]')).toBeLessThan(promptSent.indexOf('Old staging port'))

    // 5. Removing the suppression lifts the block cleanly
    expect(engine.removeRejectionSuppression(suppressions[0]!.id)).toBe(true)
    expect(engine.listRejectionSuppressions(pid)).toHaveLength(0)
    const afterRemoval = await executeCtxMemory(engine, {
      action: 'write',
      project_id: pid,
      category: 'CONFIG_VALUES',
      content: 'Activate full debug trace output across live server fleet.',
    })
    expect(afterRemoval.ok).toBe(true)
  })
})

describe('Tiered injection gate, search weighting, MCP contracts, and Review RPCs', () => {
  it('weights approved > demoted > pending in search, tags [unconfirmed], and wires all 9 review.* RPCs with audit logs', async () => {
    const dir = makeTempDir('mm-rpc-review-')
    const dbPath = join(dir, 'memory.db')
    const engine = trackEngine(new MemoryEngine({ dbPath }, { defaultHarness: 'agy' }))
    const pidA = 'proj-alpha'
    const pidB = 'proj-beta'
    engine.upsertProject(pidA, 'AlphaApp', '/alpha')
    engine.upsertProject(pidB, 'BetaApp', '/beta')

    expect(approvalStateWeight('approved')).toBe(1.0)
    expect(approvalStateWeight('demoted')).toBe(0.96)
    expect(approvalStateWeight('pending')).toBe(0.88)

    // Seed approved, demoted, and pending memories with comparable lexical content
    const mApproved = engine.writeMemory({
      projectId: pidA,
      category: 'PROJECT_RULES',
      content: 'Quasar deployment pipeline verifies checksum manifests before publish.',
      importance: 80,
      sourceKind: 'user',
    }).memory
    const mDemoted = engine.writeMemory({
      projectId: pidA,
      category: 'CONSTRAINTS',
      content: 'Quasar deployment pipeline caches checksum manifests in build folder.',
      importance: 80,
      sourceKind: 'agent',
    }).memory
    engine.demoteMemories([mDemoted.id], { actorKind: 'user', actorHarness: 'agy' })

    const mPending = engine.writeMemory({
      projectId: pidA,
      category: 'ARCHITECTURE',
      content: 'Quasar deployment pipeline emits checksum manifests for CDN upload.',
      importance: 80,
      sourceKind: 'agent',
    }).memory

    const mPendingBeta = engine.writeMemory({
      projectId: pidB,
      category: 'PROJECT_RULES',
      content: 'BetaApp requires strict OpenAPI schema validation on startup.',
      importance: 85,
      sourceKind: 'agent',
    }).memory

    // 1. Baseline eligibility: ONLY approved enters baseline (not pending, not demoted)
    expect(isBaselineEligibleMemory(engine.getMemory(mApproved.id)!)).toBe(true)
    expect(isBaselineEligibleMemory(engine.getMemory(mDemoted.id)!)).toBe(false)
    expect(isBaselineEligibleMemory(engine.getMemory(mPending.id)!)).toBe(false)

    const baselineRendered = renderBaselinePayload({
      displayName: 'AlphaApp',
      userProfile: [],
      projectMemories: engine.getBaselineMemories(pidA).projectMemories,
      userProfileBudgetTokens: 600,
      baselineBudgetTokens: 1000,
    })
    expect(baselineRendered?.includedIds).toEqual([mApproved.id])

    // 2. Search ranks approved > demoted > pending and carries approvalState on hits
    const searchRes = await engine.search({
      query: 'Quasar deployment pipeline checksum manifests',
      projectId: pidA,
      sources: ['memory'],
      includeVisible: true,
    })
    const hitApproved = searchRes.hits.find(h => h.id === mApproved.id)!
    const hitDemoted = searchRes.hits.find(h => h.id === mDemoted.id)!
    const hitPending = searchRes.hits.find(h => h.id === mPending.id)!
    expect(hitApproved.approvalState).toBe('approved')
    expect(hitDemoted.approvalState).toBe('demoted')
    expect(hitPending.approvalState).toBe('pending')
    expect(hitApproved.score).toBeGreaterThan(hitDemoted.score)
    expect(hitDemoted.score).toBeGreaterThan(hitPending.score)

    // 3. renderAutoSearchHint & ctx_search prefix pending hits with [unconfirmed] + guidance
    const autoHint = renderAutoSearchHint([hitApproved, hitPending], 0.1)!
    expect(autoHint.text).toContain('[unconfirmed]')
    expect(autoHint.text).toContain('unreviewed AI drafts')
    expect(autoHint.text).not.toContain(`[unconfirmed] (memory #${mApproved.id}`)

    const ctxSearchRes = await executeCtxSearch(engine, {
      query: 'Quasar deployment pipeline checksum manifests',
      project_id: pidA,
      sources: ['memory'],
      include_visible: true,
      min_score: 0.1,
    })
    expect(ctxSearchRes.ok).toBe(true)
    expect(ctxSearchRes.text).toContain(`[unconfirmed] (memory #${mPending.id}`)
    expect(ctxSearchRes.text).toContain('lower priority than explicit user instructions')

    // 4. ctx_memory supports approval_state list filter and exposes NO approve/demote/reject actions
    const listPending = await executeCtxMemory(engine, {
      action: 'list',
      project_id: pidA,
      approval_state: 'pending',
    })
    expect(listPending.ok).toBe(true)
    expect((listPending.data['memories'] as MemoryRecord[]).map(m => m.id)).toEqual([mPending.id])

    // 5. Attach a proposal on mApproved and verify overview + ctx_status counts
    engine.proposeMemoryChange({
      id: mApproved.id,
      projectId: pidA,
      op: 'update',
      content: 'Quasar deployment pipeline verifies SHA-256 checksum manifests before publish.',
      reason: 'Specify SHA-256 algorithm',
      actor: { actorKind: 'dreamer', actorHarness: 'agy' },
    })

    const statusRes = await executeCtxStatus(engine, { project_id: pidA, runDoctor: false })
    expect(statusRes.ok).toBe(true)
    expect(statusRes.data['pendingReviewCount']).toBe(3) // mApproved(proposal) + mPending + mPendingBeta
    expect(statusRes.data['proposalCount']).toBe(1)
    expect(statusRes.text).toContain('Review Queue: 3')

    const ac = new AbortController()
    const overviewRpc = await dispatchMagicMemoryAction(engine, 'overview', { projectId: pidA }, ac.signal)
    expect(overviewRpc.ok).toBe(true)
    const overviewVal = (overviewRpc as { ok: true; value: { overview: MagicMemoryOverview } }).value.overview
    expect(overviewVal.pendingReviewCount).toBe(3)
    expect(overviewVal.proposalCount).toBe(1)

    // 6. Test all 9 review.* RPC actions
    const listRpc = await dispatchMagicMemoryAction(engine, 'review.list', { bucket: 'all' }, ac.signal)
    expect(listRpc.ok).toBe(true)
    const queue = (listRpc as { ok: true; value: ReviewQueueResponse }).value
    expect(queue.projectId).toBe('*')
    expect(queue.counts).toEqual({ all: 3, pending: 2, proposals: 1, issues: 0 })
    const betaItem = queue.items.find(i => i.memory.id === mPendingBeta.id)!
    expect(betaItem.projectName).toBe('BetaApp')
    expect(betaItem.willEnterBaseline).toBe(true)
    expect(betaItem.maxChars).toBe(280)

    const previewRpc = await dispatchMagicMemoryAction(engine, 'review.baselinePreview', { projectId: pidA }, ac.signal)
    expect(previewRpc.ok).toBe(true)
    const preview = (previewRpc as { ok: true; value: BaselinePreviewResponse }).value
    expect(preview.projectMemories.map(i => i.memory.id)).toEqual([mApproved.id])
    expect(preview.projectBudget.includedCount).toBe(1)
    expect(preview.projectBudget.overBudget).toBe(false)
    expect(preview.totalEstimatedTokens).toBeGreaterThan(0)
    expect(preview.renderedText).toContain('<magic-memory-baseline>')

    // Verify ctx_memory(update) on an approved memory resets it to pending and returns length metadata
    const agentUpdateApproved = await executeCtxMemory(engine, {
      action: 'update',
      project_id: pidA,
      id: mApproved.id,
      content: 'Quasar deployment pipeline verifies SHA-256 checksums and signatures before publish.',
    })
    expect(agentUpdateApproved.ok).toBe(true)
    expect(agentUpdateApproved.data['approvalState']).toBe('pending')
    expect(agentUpdateApproved.data['maxChars']).toBe(280)
    expect(agentUpdateApproved.text).toContain('reset to pending')
    // Re-approve mApproved and restore its update proposal for RPC proposal testing below
    engine.approveMemories([mApproved.id], { actorKind: 'user', actorHarness: 'agy' })
    engine.proposeMemoryChange({
      id: mApproved.id,
      projectId: pidA,
      op: 'update',
      content: 'Quasar deployment pipeline verifies SHA-256 checksum manifests before publish.',
      reason: 'Specify SHA-256 algorithm',
      actor: { actorKind: 'dreamer', actorHarness: 'agy' },
    })

    // Verify bucket='issues' returns conflict counterpart and bucket='proposals' returns only proposals
    engine.updateMemoryMetadata(mPending.id, {
      verificationState: 'conflict',
      conflictWithId: mApproved.id,
      conflictReason: 'contradicts publish policy',
    })
    const issuesRpc = await dispatchMagicMemoryAction(engine, 'review.list', { bucket: 'issues', projectId: pidA }, ac.signal)
    expect(issuesRpc.ok).toBe(true)
    const issuesQueue = (issuesRpc as { ok: true; value: ReviewQueueResponse }).value
    expect(issuesQueue.items).toHaveLength(1)
    expect(issuesQueue.items[0]!.memory.id).toBe(mPending.id)
    expect(issuesQueue.items[0]!.conflictCounterpart?.id).toBe(mApproved.id)
    const proposalsRpc = await dispatchMagicMemoryAction(engine, 'review.list', { bucket: 'proposals' }, ac.signal)
    expect(proposalsRpc.ok).toBe(true)
    expect((proposalsRpc as { ok: true; value: ReviewQueueResponse }).value.items.map(i => i.memory.id)).toEqual([mApproved.id])

    // Approve with inline edit
    const approveRpc = await dispatchMagicMemoryAction(engine, 'review.approve', {
      id: mPendingBeta.id,
      content: 'BetaApp enforces strict OpenAPI 3.1 schema validation at boot.',
    }, ac.signal)
    expect(approveRpc.ok).toBe(true)
    expect(engine.getMemory(mPendingBeta.id)!.approvalState).toBe('approved')
    expect(engine.getMemory(mPendingBeta.id)!.content).toContain('OpenAPI 3.1')

    // Demote via RPC
    const demoteRpc = await dispatchMagicMemoryAction(engine, 'review.demote', { ids: [mPending.id] }, ac.signal)
    expect(demoteRpc.ok).toBe(true)
    expect(engine.getMemory(mPending.id)!.approvalState).toBe('demoted')

    // Accept proposal via RPC
    const acceptPropRpc = await dispatchMagicMemoryAction(engine, 'review.acceptProposal', { id: mApproved.id }, ac.signal)
    expect(acceptPropRpc.ok).toBe(true)
    expect(engine.getMemory(mApproved.id)!.content).toContain('SHA-256')
    expect(engine.getMemory(mApproved.id)!.proposalOp).toBeNull()

    // Dismiss proposal via RPC
    engine.proposeMemoryChange({
      id: mApproved.id,
      projectId: pidA,
      op: 'archive',
      reason: 'Test dismiss path',
      actor: { actorKind: 'dreamer', actorHarness: 'agy' },
    })
    const dismissPropRpc = await dispatchMagicMemoryAction(engine, 'review.dismissProposal', { id: mApproved.id }, ac.signal)
    expect(dismissPropRpc.ok).toBe(true)
    expect(engine.getMemory(mApproved.id)!.proposalOp).toBeNull()
    expect(engine.getMemory(mApproved.id)!.status).toBe('active')

    // Reject + list suppressions + remove suppression via RPC
    const rejectRpc = await dispatchMagicMemoryAction(engine, 'review.reject', {
      ids: [mPending.id],
      reason: 'Unneeded draft',
    }, ac.signal)
    expect(rejectRpc.ok).toBe(true)
    expect(engine.getMemory(mPending.id)!.status).toBe('archived')

    const supListRpc = await dispatchMagicMemoryAction(engine, 'review.suppressionsList', {}, ac.signal)
    expect(supListRpc.ok).toBe(true)
    const sups = (supListRpc as { ok: true; value: { suppressions: RejectionSuppressionRecord[] } }).value.suppressions
    expect(sups).toHaveLength(1)
    expect(sups[0]!.projectName).toBe('AlphaApp')

    const supRemoveRpc = await dispatchMagicMemoryAction(engine, 'review.suppressionsRemove', { id: sups[0]!.id }, ac.signal)
    expect(supRemoveRpc.ok).toBe(true)
    expect(engine.listRejectionSuppressions()).toHaveLength(0)

    // Verify audited JSONL events recorded under isolated temp dir logs
    const logPath = resolveStructuredLogPath(new Date(), {}, join(dir, 'logs'))
    const logContent = readFileSync(logPath, 'utf8')
    expect(logContent).toContain('rpc.review.approve')
    expect(logContent).toContain('rpc.review.demote')
    expect(logContent).toContain('rpc.review.acceptProposal')
    expect(logContent).toContain('rpc.review.dismissProposal')
    expect(logContent).toContain('rpc.review.reject')
    expect(logContent).toContain('rpc.review.suppressionsRemove')
  })
})
